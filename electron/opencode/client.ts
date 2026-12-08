import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  OpencodeCreateSessionInput,
  OpencodeEndpoint,
  OpencodeEvent,
  OpencodeMessage,
  OpencodeModel,
  OpencodeModelRef,
  OpencodeSessionInfo,
} from './types.js'
import { readSseFrames } from './sse.js'

/**
 * OpenCode 本地服务客户端。
 *
 * 发现顺序：
 *   1. 调用方显式传入的 apiUrl（设置页可覆盖）
 *   2. `opencode-cli service status` 输出的 URL（桌面端随附 CLI）
 *   3. 兜底 http://127.0.0.1:28894
 *
 * 认证：HTTP Basic，用户名固定 `opencode`，密码来自
 *   ~/.config/opencode/service.json（Windows 同为 %USERPROFILE%\.config\opencode）。
 *   密码可能随服务重启轮换，因此每次请求前读取，不落盘、不进日志。
 */

const DEFAULT_SERVICE_URL = 'http://127.0.0.1:28894'
const URL_CACHE_TTL_MS = 60_000

export class OpencodeError extends Error {
  constructor(
    readonly status: number,
    readonly tag: string,
    message: string,
    readonly retryAfterMs?: number,
    readonly providerID?: string,
  ) {
    super(message)
    this.name = 'OpencodeError'
  }
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || (e as { code?: string }).code === 'ABORT_ERR')
}

export function serviceJsonPath(): string {
  return path.join(os.homedir(), '.config', 'opencode', 'service.json')
}

export async function readServicePassword(): Promise<string> {
  try {
    const raw = await fsp.readFile(serviceJsonPath(), 'utf8')
    const parsed = JSON.parse(raw) as { password?: unknown }
    if (typeof parsed.password === 'string' && parsed.password.length > 0) return parsed.password
  } catch {
    // 下面统一抛配置错误
  }
  throw new OpencodeError(
    0,
    'config',
    `未找到 OpenCode 服务凭据（${serviceJsonPath()}）。请先启动并登录 OpenCode 桌面端。`,
  )
}

let cachedUrl: { url: string; at: number } | null = null
let cachedCli: { file: string | null; at: number } | null = null

/** 清空发现缓存（测试/服务重启后可用） */
export function resetEndpointCache(): void {
  cachedUrl = null
  cachedCli = null
}

export async function discoverEndpoint(overrideUrl?: string): Promise<OpencodeEndpoint> {
  const password = await readServicePassword()
  const url = overrideUrl?.trim() ? normalizeBaseUrl(overrideUrl) : await resolveServiceUrl()
  return { url, password }
}

function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(trimmed)) throw new OpencodeError(0, 'config', `API 端点不合法: ${url}`)
  return trimmed
}

async function resolveServiceUrl(): Promise<string> {
  if (cachedUrl && Date.now() - cachedUrl.at < URL_CACHE_TTL_MS) return cachedUrl.url
  const fromCli = await readCliServiceUrl().catch(() => null)
  const url = fromCli ?? DEFAULT_SERVICE_URL
  cachedUrl = { url, at: Date.now() }
  return url
}

async function readCliServiceUrl(): Promise<string | null> {
  const cli = await findCli()
  if (!cli) return null
  const stdout = await execFileText(cli, ['service', 'status'])
  const match = stdout.match(/https?:\/\/[^\s"']+/)
  return match ? match[0].replace(/\/+$/, '') : null
}

async function findCli(): Promise<string | null> {
  if (cachedCli && Date.now() - cachedCli.at < URL_CACHE_TTL_MS) return cachedCli.file

  const roots: string[] = []
  if (process.platform === 'win32' && process.env.APPDATA) {
    roots.push(path.join(process.env.APPDATA, 'ai.opencode.desktop', 'cli'))
  }
  if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Application Support', 'ai.opencode.desktop', 'cli'))
  }
  roots.push(
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'ai.opencode.desktop', 'cli'),
    path.join(os.homedir(), '.opencode', 'bin'),
  )

  const exe = process.platform === 'win32' ? 'opencode-cli.exe' : 'opencode'
  for (const root of roots) {
    let versions: string[]
    try {
      versions = await fsp.readdir(root)
    } catch {
      continue
    }
    versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const version of versions) {
      const file = path.join(root, version, exe)
      if (fs.existsSync(file)) {
        cachedCli = { file, at: Date.now() }
        return file
      }
    }
  }

  // PATH 兜底（部分安装方式会把 CLI 放进 PATH）
  for (const name of ['opencode-cli', 'opencode']) {
    try {
      await execFileText(name, ['--version'])
      cachedCli = { file: name, at: Date.now() }
      return name
    } catch {
      // 继续尝试下一个
    }
  }

  cachedCli = { file: null, at: Date.now() }
  return null
}

function execFileText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout ?? ''))
    })
  })
}

function basicAuth(ep: OpencodeEndpoint): string {
  return 'Basic ' + Buffer.from(`opencode:${ep.password}`).toString('base64')
}

export interface ListSessionsParams {
  directory?: string
  limit?: number
  order?: 'asc' | 'desc'
  search?: string
}

export class OpencodeClient {
  constructor(readonly ep: OpencodeEndpoint) {}

  private async fetchRaw(pathname: string, init: RequestInit = {}): Promise<Response> {
    let res: Response
    try {
      res = await fetch(`${this.ep.url}${pathname}`, {
        ...init,
        headers: {
          Authorization: basicAuth(this.ep),
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      })
    } catch (e) {
      if (isAbortError(e)) throw e
      const detail = e instanceof Error ? e.message : String(e)
      throw new OpencodeError(0, 'network', `无法连接 OpenCode 服务（${this.ep.url}）：${detail}`)
    }

    if (!res.ok) throw await toOpencodeError(res)
    return res
  }

  private async request<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchRaw(pathname, init)
    if (res.status === 204) return undefined as T
    const text = await res.text()
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }

  async info(): Promise<{ version: string; urls?: string[]; pid?: number }> {
    return this.request('/api/info')
  }

  async models(): Promise<OpencodeModel[]> {
    const r = await this.request<{ data?: OpencodeModel[] }>('/api/model')
    return Array.isArray(r?.data) ? r.data : []
  }

  async listSessions(params: ListSessionsParams = {}): Promise<OpencodeSessionInfo[]> {
    const parts: string[] = []
    if (params.directory) parts.push(`directory=${encodeURIComponent(params.directory)}`)
    if (params.limit) parts.push(`limit=${params.limit}`)
    if (params.order) parts.push(`order=${params.order}`)
    if (params.search) parts.push(`search=${encodeURIComponent(params.search)}`)
    const suffix = parts.length > 0 ? `?${parts.join('&')}` : ''
    const r = await this.request<{ data?: OpencodeSessionInfo[] }>(`/api/session${suffix}`)
    return Array.isArray(r?.data) ? r.data : []
  }

  async createSession(input: OpencodeCreateSessionInput): Promise<OpencodeSessionInfo> {
    const r = await this.request<{ data: OpencodeSessionInfo }>('/api/session', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    if (!r?.data?.id) throw new OpencodeError(0, 'protocol', 'OpenCode 返回的会话数据缺少 id')
    return r.data
  }

  async prompt(sessionID: string, text: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    })
  }

  async switchModel(sessionID: string, model: OpencodeModelRef): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionID)}/model`, {
      method: 'POST',
      body: JSON.stringify({ model }),
    })
  }

  async interrupt(sessionID: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionID)}/interrupt`, { method: 'POST' })
  }

  async messages(sessionID: string): Promise<OpencodeMessage[]> {
    const r = await this.request<{ data?: OpencodeMessage[] }>(
      `/api/session/${encodeURIComponent(sessionID)}/message`,
    )
    return Array.isArray(r?.data) ? r.data : []
  }

  async deleteSession(sessionID: string): Promise<void> {
    try {
      await this.request(`/api/session/${encodeURIComponent(sessionID)}`, { method: 'DELETE' })
    } catch (e) {
      // 已删除/不存在视为成功（清理路径不应打断主流程）
      if (e instanceof OpencodeError && e.status === 404) return
      throw e
    }
  }

  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: 'once' | 'always' | 'reject',
  ): Promise<void> {
    await this.request(
      `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
      { method: 'POST', body: JSON.stringify({ decision }) },
    )
  }

  /** 等待会话 agent loop 空闲（204） */
  async waitIdle(sessionID: string): Promise<void> {
    await this.request(`/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, { method: 'POST' })
  }

  /**
   * 订阅全局事件流。注意：
   * - `types` 必须重复传参（`?types=a&types=b`），逗号串会 400
   * - 流是全局的（所有 location/session），消费方按 data.sessionID 过滤
   * - 慢消费者会被服务端断开并丢事件，最终文本应以 /message 为准
   */
  async *subscribe(types: string[], signal?: AbortSignal): AsyncGenerator<OpencodeEvent> {
    const qs = new URLSearchParams()
    for (const type of types) qs.append('types', type)
    const res = await this.fetchRaw(`/api/event?${qs}`, {
      headers: { Accept: 'text/event-stream' },
      signal,
    })
    if (!res.body) throw new OpencodeError(0, 'protocol', 'OpenCode 事件流不可用（响应无 body）')

    for await (const frame of readSseFrames(res.body, signal)) {
      try {
        yield JSON.parse(frame.data) as OpencodeEvent
      } catch {
        // 非 JSON 帧（插件自定义事件等）忽略
      }
    }
  }
}

interface OpencodeErrorBody {
  _tag?: string
  message?: string
  retryAfterMs?: number
  providerID?: string
}

async function toOpencodeError(res: Response): Promise<OpencodeError> {
  const raw = await res.text().catch(() => '')
  let body: OpencodeErrorBody | null = null
  try {
    body = raw ? (JSON.parse(raw) as OpencodeErrorBody) : null
  } catch {
    body = null
  }
  const tag = body?._tag ?? 'http'
  const message = body?.message ?? (raw ? raw.slice(0, 300) : `HTTP ${res.status}`)
  return new OpencodeError(res.status, tag, message, body?.retryAfterMs, body?.providerID)
}
