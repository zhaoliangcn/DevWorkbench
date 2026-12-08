import crypto from 'node:crypto'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express'
import { OpencodeClient, OpencodeError, discoverEndpoint } from './client.js'
import { formatModelRef, parseModelRef } from './model-ref.js'
import { buildBridgePrompt, type BridgeChatMessage } from './prompt.js'
import { runSession } from './run.js'
import type { OpencodeModel, OpencodeModelInfo } from './types.js'

/**
 * 方案 A：把 OpenCode 的会话接口包装成 OpenAI 兼容子集，
 * 供知识库的 `src/workspaces/knowledge/utils/ai.ts` 直接使用（该文件无需改动）。
 *
 *   GET  /v1/models
 *   POST /v1/chat/completions   （stream: true / false）
 *
 * 设计要点：
 * - 每个请求一个临时 OpenCode 会话，结束即删（metadata.devworkbench='bridge' 便于清扫）
 * - 会话权限全 deny + prompt 里硬性要求“不调用工具”：知识库动作只需要纯文本
 * - 只允许本机回环地址访问，并复用 DevWorkbench 自己的 API Key 鉴权
 * - 免费模型的额度限制（429 + retryAfterMs）原样映射成 Retry-After
 */

export interface BridgeOptions {
  /** DevWorkbench 的 API Key（与 /api 路由同一份） */
  getApiKey: () => string
  /** 单轮超时，默认 180s */
  timeoutMs?: number
  /** 覆盖服务地址（设置页可配；为空则自动发现） */
  getApiUrl?: () => string | undefined
  /** 并发上限，默认 2（免费模型本来就有额度限制） */
  maxConcurrency?: number
}

const DEFAULT_TIMEOUT_MS = 180_000
const MODEL_CACHE_TTL_MS = 60_000
const BRIDGE_TAG = 'bridge'
/** 桥接会话的工作目录：空目录，避免模型工具碰到用户文件 */
const BRIDGE_SCRATCH_DIR = path.join(os.tmpdir(), 'devworkbench-opencode-bridge')

interface CachedModels {
  at: number
  models: OpencodeModel[]
}

const modelCache = new Map<string, CachedModels>()

const mountedApps = new WeakSet<Express>()

/** 挂载桥接路由（幂等：同一 app 重复调用会被跳过） */
export function mountOpencodeBridge(app: Express, options: BridgeOptions): void {
  if (mountedApps.has(app)) return
  mountedApps.add(app)

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const limiter = new Semaphore(Math.max(1, options.maxConcurrency ?? 2))

  const authorize: RequestHandler = (req, res, next) => {
    if (!isLoopback(req)) {
      respondError(res, 403, '仅允许本机访问 OpenCode 桥接', 'permission_error')
      return
    }
    const expected = options.getApiKey()?.trim() ?? ''
    if (!expected) {
      respondError(res, 503, 'DevWorkbench 的 API Key 未初始化，请重启应用', 'configuration_error')
      return
    }
    const header = req.header('authorization') ?? ''
    const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]
    const provided = (bearer ?? req.header('x-api-key') ?? '').trim()
    if (!provided || !safeEqual(provided, expected)) {
      respondError(res, 401, 'Invalid API key', 'authentication_error', 'invalid_api_key')
      return
    }
    next()
  }

  app.get(
    '/v1/models',
    authorize,
    wrap(async (_req, res) => {
      const client = await createClient(options)
      const models = await loadModels(client)
      const data = models
        .filter((m) => (m.type ?? 'chat') === 'chat')
        .flatMap((m) => {
          const base = `${m.providerID}/${m.modelID}`
          const entry = (id: string) => ({ id, object: 'model', owned_by: m.providerID, created: 0 })
          const variants = Array.isArray((m as { variants?: { id?: string }[] }).variants)
            ? ((m as { variants?: { id?: string }[] }).variants ?? [])
                .map((v) => (typeof v?.id === 'string' ? `${base}#${v.id}` : null))
                .filter((v): v is string => Boolean(v))
            : []
          return [entry(base), ...variants.map(entry)]
        })
      res.json({ object: 'list', data })
    }, 'list-models'),
  )

  app.post(
    '/v1/chat/completions',
    authorize,
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as {
        model?: unknown
        messages?: unknown
        stream?: unknown
      }
      if (typeof body.model !== 'string' || !body.model.trim()) {
        respondError(res, 400, 'model 字段必填（格式：provider/model，例如 opencode/deepseek-v4.1-flash-free）', 'invalid_request_error', 'missing_model')
        return
      }
      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        respondError(res, 400, 'messages 必须是非空数组', 'invalid_request_error', 'invalid_messages')
        return
      }

      let ref
      try {
        ref = parseModelRef(body.model)
      } catch (e) {
        respondError(res, 400, e instanceof Error ? e.message : 'model 不合法', 'invalid_request_error', 'invalid_model')
        return
      }

      const stream = body.stream === true
      const messages = body.messages as BridgeChatMessage[]
      const promptText = buildBridgePrompt(messages)
      const modelLabel = formatModelRef(ref)

      const acquired = await limiter.acquire(30_000).then(
        () => true,
        () => false,
      )
      if (!acquired) {
        respondError(res, 503, 'OpenCode 桥接繁忙（免费模型并发上限 2），请稍后重试', 'service_unavailable', 'bridge_busy')
        return
      }

      try {
        await handleCompletion({ options, timeoutMs, res, ref, modelLabel, promptText, stream })
      } finally {
        limiter.release()
      }
    }, 'chat-completions'),
  )
}

interface CompletionContext {
  options: BridgeOptions
  timeoutMs: number
  res: Response
  ref: ReturnType<typeof parseModelRef>
  modelLabel: string
  promptText: string
  stream: boolean
}

async function handleCompletion(ctx: CompletionContext): Promise<void> {
  const { options, res, ref, modelLabel, promptText, stream, timeoutMs } = ctx
  const client = await createClient(options)

  // 临时会话跑在空目录里：即使模型调用工具也看不到 Vault 里的任何文件
  await fsp.mkdir(BRIDGE_SCRATCH_DIR, { recursive: true }).catch(() => undefined)

  const session = await client.createSession({
    location: { directory: BRIDGE_SCRATCH_DIR },
    model: ref,
    title: `DevWorkbench bridge · ${modelLabel}`,
    metadata: { devworkbench: BRIDGE_TAG },
    // 注意（实测）：不能 deny `read` —— OpenCode 内部要靠 read 读取上下文/配置，
    // 拒绝 read 会让免费模型的请求直接报 “Free usage limit reached”。
    // 先全 deny 再单独放行 read，既不执行工具也保证内部读取可用。
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
    ],
  })

  const completionId = `chatcmpl-${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)

  const ac = new AbortController()
  let clientGone = false
  res.on('close', () => {
    if (res.writableEnded) return
    clientGone = true
    ac.abort()
    // 客户端断连后不要把会话留在后台继续跑
    void client.interrupt(session.id).catch(() => undefined)
  })

  let committed = false
  let sentDelta = false
  const commitStream = (): void => {
    if (committed || res.headersSent || res.writableEnded) {
      committed = true
      return
    }
    committed = true
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()
  }
  const writeChunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
    if (res.writableEnded) return
    const chunk = {
      id: completionId,
      object: 'chat.completion.chunk',
      created,
      model: modelLabel,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }
    res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }

  let outcome
  try {
    outcome = await runSession(client, {
      sessionID: session.id,
      timeoutMs,
      signal: ac.signal,
      start: () => client.prompt(session.id, promptText),
      onEvent: (event) => {
        const data = event.data ?? {}
        if (event.type === 'session.text.delta') {
          const delta = typeof data.delta === 'string' ? data.delta : ''
          if (!stream || !delta) return
          commitStream()
          sentDelta = true
          writeChunk({ content: delta })
          return
        }
        if (event.type === 'permission.asked') {
          // 防御性兜底：权限全 deny 时不应出现；真出现了也一律拒绝
          const requestID = typeof data.id === 'string' ? data.id : ''
          if (requestID) void client.replyPermission(session.id, requestID, 'reject').catch(() => undefined)
        }
      },
    })
  } finally {
    void client.deleteSession(session.id).catch(() => undefined)
  }

  if (clientGone) return

  if (stream) {
    if (!outcome.success && !sentDelta && !committed) {
      // 还没承诺 200，可以直接给出真实状态码
      applyOutcomeError(res, outcome, modelLabel)
      return
    }
    commitStream()
    if (!outcome.success && !sentDelta && outcome.error) {
      writeChunk({ content: outcome.error })
    }
    writeChunk({}, 'stop')
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n')
      res.end()
    }
    return
  }

  if (!outcome.success) {
    applyOutcomeError(res, outcome, modelLabel)
    return
  }

  const promptTokens = estimateTokens(promptText)
  const completionTokens = estimateTokens(outcome.text)
  res.json({
    id: completionId,
    object: 'chat.completion',
    created,
    model: modelLabel,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: outcome.text },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  })
}

function applyOutcomeError(res: Response, outcome: { error?: string; timedOut?: boolean }, modelLabel: string): void {
  if (outcome.timedOut) {
    respondError(res, 504, outcome.error ?? 'OpenCode 执行超时', 'timeout_error', 'opencode_timeout', modelLabel)
    return
  }
  respondError(res, 502, outcome.error ?? 'OpenCode 执行失败', 'upstream_error', 'opencode_failed', modelLabel)
}

async function createClient(options: BridgeOptions): Promise<OpencodeClient> {
  const endpoint = await discoverEndpoint(options.getApiUrl?.())
  return new OpencodeClient(endpoint)
}

async function loadModels(client: OpencodeClient): Promise<OpencodeModel[]> {
  const cached = modelCache.get(client.ep.url)
  if (cached && Date.now() - cached.at < MODEL_CACHE_TTL_MS) return cached.models
  const models = await client.models()
  modelCache.set(client.ep.url, { at: Date.now(), models })
  return models
}

/** 供设置页/诊断使用：模型摘要（带 free 判定） */
export function toModelInfo(model: OpencodeModel): OpencodeModelInfo {
  const costs = Array.isArray(model.cost) ? model.cost : []
  const free = model.id.endsWith('-free') || (costs.length > 0 && costs.every((c) => (c.input ?? 0) === 0 && (c.output ?? 0) === 0))
  return {
    id: `${model.providerID}/${model.modelID}`,
    providerID: model.providerID,
    modelID: model.modelID,
    name: model.name ?? model.modelID,
    free,
    tools: model.capabilities?.tools === true,
    context: model.limit?.context ?? 0,
    output: model.limit?.output ?? 0,
    status: model.status ?? 'active',
  }
}

/** 清扫遗留的桥接会话（进程崩溃/请求被强杀时兜底）；返回删除数量 */
export async function sweepBridgeSessions(client: OpencodeClient, olderThanMs = 3_600_000): Promise<number> {
  const sessions = await client.listSessions({ limit: 50, order: 'desc' })
  const now = Date.now()
  let removed = 0
  for (const session of sessions) {
    if (session.metadata?.devworkbench !== BRIDGE_TAG) continue
    const updated = session.time?.updated ?? session.time?.created ?? 0
    if (updated > 0 && now - updated < olderThanMs) continue
    try {
      await client.deleteSession(session.id)
      removed += 1
    } catch {
      // 单条失败不影响其他
    }
  }
  return removed
}

// ============ 工具函数 ============

function isLoopback(req: Request): boolean {
  const ip = req.socket.remoteAddress ?? ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}

function respondError(
  res: Response,
  status: number,
  message: string,
  type: string,
  code?: string,
  model?: string,
): void {
  if (res.headersSent || res.writableEnded) {
    if (!res.writableEnded) res.end()
    return
  }
  res.status(status).json({
    error: {
      message,
      type,
      ...(code ? { code } : {}),
      ...(model ? { model } : {}),
    },
  })
}

function wrap(fn: (req: Request, res: Response) => Promise<void>, label: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      const mapped = mapOpencodeError(error, label)
      if (!mapped) {
        next(error)
        return
      }
      if (mapped.retryAfterSeconds) res.set('Retry-After', String(mapped.retryAfterSeconds))
      respondError(res, mapped.status, mapped.message, mapped.type, mapped.code)    })
  }
}

interface MappedError {
  status: number
  message: string
  type: string
  code?: string
  retryAfterSeconds?: number
}

export function mapOpencodeError(error: unknown, label = 'bridge'): MappedError | null {
  if (error instanceof OpencodeError) {
    if (error.status === 429) {
      return {
        status: 429,
        message: error.message,
        type: 'rate_limit_error',
        code: 'free_usage_limit',
        retryAfterSeconds: error.retryAfterMs ? Math.max(1, Math.ceil(error.retryAfterMs / 1000)) : undefined,
      }
    }
    if (error.tag === 'config') {
      return { status: 503, message: error.message, type: 'configuration_error', code: 'opencode_credentials' }
    }
    if (error.tag === 'network' || error.status === 0) {
      return {
        status: 503,
        message: `OpenCode 未运行或无法访问（${error.message}）。请先启动并登录 OpenCode 桌面端。`,
        type: 'service_unavailable',
        code: 'opencode_unavailable',
      }
    }
    if (error.status === 401 || error.status === 403) {
      return {
        status: 503,
        message: 'OpenCode 服务凭据已失效（可能刚重启过），请重启 DevWorkbench 重试',
        type: 'configuration_error',
        code: 'opencode_credentials',
      }
    }
    return {
      status: 502,
      message: error.message,
      type: 'upstream_error',
      code: error.tag || 'opencode_error',
    }
  }
  if (error instanceof Error && (error.name === 'AbortError' || (error as { code?: string }).code === 'ABORT_ERR')) {
    return { status: 504, message: 'OpenCode 请求已取消', type: 'timeout_error', code: 'opencode_aborted' }
  }
  if (error instanceof SyntaxError) {
    return {
      status: 502,
      message: `解析 OpenCode 响应失败（${label}）：${error.message}`,
      type: 'upstream_error',
      code: 'opencode_protocol',
    }
  }
  if (error instanceof Error) {
    return { status: 502, message: error.message, type: 'upstream_error', code: 'bridge_error' }
  }
  return { status: 500, message: 'OpenCode 桥接内部错误', type: 'internal_error', code: 'bridge_error' }
}

function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(text.length / 4))
}

/** 极简并发闸门（免费模型并发过高会互相拖慢/触发限流） */
class Semaphore {
  private active = 0
  private readonly waiters: (() => void)[] = []

  constructor(private readonly max: number) {}

  acquire(timeoutMs: number): Promise<void> {
    if (this.active < this.max) {
      this.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const grant = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const index = this.waiters.indexOf(grant)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error('bridge busy'))
      }, timeoutMs)
      timer.unref?.()
      this.waiters.push(grant)
    })
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
}

