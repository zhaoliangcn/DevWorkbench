import { OpencodeClient, discoverEndpoint } from './client.js'
import { formatModelRef, parseModelRef } from './model-ref.js'
import { autoRejectActions, buildPermissionRules, OPENCODE_ACTIONS } from './policy.js'
import { runSession } from './run.js'
import type { OpencodeEvent, OpencodeModelRef, OpencodePermissionRule } from './types.js'

/**
 * 方案 B：AI 助手直连 OpenCode 本地服务（provider: 'opencode'）。
 *
 * 对上层（electron/ipc/assistant.ts）暴露与 dev-assistant-ts `App` 相同的最小面：
 *   sessionId / sessionStore.getFilePath() / llm.{providerNames,activeConfig,setActiveByName}
 *   tools.listNames() / approval.setDisabled() / run() / close() / replaceLlm()
 * 这样渲染层的 `assistant:events` 协议、审批墙、状态栏都无需改动。
 *
 * 事件映射（与方案文档 §6.5 一致）：
 *   session.text.delta        → assistantStreamDelta
 *   session.reasoning.delta   → reasoningDelta
 *   session.tool.input.started→ 仅缓存 callId→name（不出事件）
 *   session.tool.called       → toolCall
 *   session.tool.success/failed → toolResult
 *   permission.asked          → approvalRequest（审批墙开）或自动放行/拒绝
 *   session.step.ended        → status（tokens/成本）
 */

export interface RunnerModel {
  name: string
  /** `provider/model` 或 `provider/model#variant` */
  model: string
}

export interface OpencodeRunnerOptions {
  workingDir: string
  models: RunnerModel[]
  activeModel?: string
  approvalEnabled?: boolean
  /** 已与宿主默认基线合并后的禁用清单 */
  disabledTools?: string[]
  /** 需要人工审批的工具清单 */
  needsApprovalTools?: string[]
  /** 单轮超时，默认 10 分钟 */
  timeoutMs?: number
  /** 事件出口（assistant:events 广播） */
  emit: (event: unknown) => void
  /** 覆盖服务地址（可选） */
  getApiUrl?: () => string | undefined
}

const DEFAULT_RUN_TIMEOUT_MS = 600_000
const APPROVAL_TIMEOUT_SECONDS = 120

interface PendingPermission {
  resolve: (decision: 'once' | 'reject') => void
  timer: ReturnType<typeof setTimeout>
}

export class OpencodeRunner {
  static async create(options: OpencodeRunnerOptions): Promise<OpencodeRunner> {
    const endpoint = await discoverEndpoint(options.getApiUrl?.())
    const runner = new OpencodeRunner(new OpencodeClient(endpoint), options)
    await runner.openSession()
    return runner
  }

  sessionId = ''
  /** 与 App 对齐：OpenCode 会话不落本地轨迹文件 */
  readonly sessionStore = { getFilePath: (): string | null => null }
  readonly tools = { listNames: (): string[] => [...OPENCODE_ACTIONS] }
  readonly approval: { isDisabled: () => boolean; setDisabled: (disabled: boolean) => void }
  readonly llm: {
    providerNames: () => string[]
    activeConfig: () => { name: string; model: string } | null
    setActiveByName: (name: string) => boolean
  }

  private readonly client: OpencodeClient
  private readonly emit: (event: unknown) => void
  private readonly workingDir: string
  private readonly timeoutMs: number
  private readonly disabledActions: Set<string>
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly callNames = new Map<string, string>()

  private models: RunnerModel[]
  private activeIndex = 0
  private approvalEnabled: boolean
  private readonly permissionRules: OpencodePermissionRule[]
  private busy = false
  private currentAbort: AbortController | null = null
  private approvalSeq = 0
  private closed = false

  private constructor(client: OpencodeClient, options: OpencodeRunnerOptions) {
    this.client = client
    this.emit = options.emit
    this.workingDir = options.workingDir
    this.timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS
    this.models = options.models
    this.approvalEnabled = options.approvalEnabled ?? false
    this.disabledActions = autoRejectActions(options.disabledTools ?? [])
    this.permissionRules = buildPermissionRules(options.disabledTools ?? [], options.needsApprovalTools ?? [])
    const preferred = options.activeModel
      ? this.models.findIndex((m) => m.name === options.activeModel)
      : -1
    this.activeIndex = preferred >= 0 ? preferred : 0

    this.approval = {
      isDisabled: () => !this.approvalEnabled,
      setDisabled: (disabled: boolean) => {
        this.approvalEnabled = !disabled
      },
    }
    this.llm = {
      providerNames: () => ['opencode'],
      activeConfig: () => this.activeModelConfig(),
      setActiveByName: (name: string) => this.setActiveByName(name),
    }
  }

  /** 当前活跃模型的完整配置（渲染端状态栏展示用） */
  private activeModelConfig(): { name: string; model: string } | null {
    const model = this.models[this.activeIndex]
    return model ? { name: model.name, model: model.model } : null
  }

  private activeRef(): OpencodeModelRef {
    const model = this.models[this.activeIndex]
    if (!model) throw new Error('未配置 OpenCode 模型')
    return parseModelRef(model.model)
  }

  private async openSession(): Promise<void> {
    const ref = this.activeRef()
    const session = await this.client.createSession({
      location: { directory: this.workingDir },
      model: ref,
      title: `DevWorkbench 助手 · ${formatModelRef(ref)}`,
      metadata: { devworkbench: 'assistant' },
      // 绝不用 deny read（会触发免费额度 429），见 policy.ts
      permissions: this.permissionRules,
    })
    this.sessionId = session.id
  }

  setActiveByName(name: string): boolean {
    const index = this.models.findIndex((m) => m.name === name)
    if (index < 0) return false
    this.activeIndex = index
    if (this.sessionId) {
      void this.client.switchModel(this.sessionId, this.activeRef()).catch((e) => {
        this.emit({ kind: 'status', content: `切换模型失败：${errorMessage(e)}` })
      })
    }
    return true
  }

  /** 与 App.replaceLlm 对齐：热替换模型配置 */
  async replaceLlm(models: RunnerModel[]): Promise<void> {
    const activeName = this.models[this.activeIndex]?.name
    this.models = models
    const index = activeName ? models.findIndex((m) => m.name === activeName) : -1
    this.activeIndex = index >= 0 ? index : 0
    if (this.sessionId) {
      await this.client.switchModel(this.sessionId, this.activeRef())
    }
  }

  /** 新建会话（沿用当前配置；旧会话保留在 OpenCode 侧） */
  async newSession(): Promise<void> {
    if (this.busy) throw new Error('Agent 正在执行，无法切换会话')
    this.rejectAllPending()
    this.sessionId = ''
    await this.openSession()
  }

  /** 恢复既有 OpenCode 会话（参数为 ses_* id） */
  async resume(sessionID: string): Promise<void> {
    if (this.busy) throw new Error('Agent 正在执行，无法切换会话')
    if (!/^ses[_-]/i.test(sessionID.trim())) throw new Error('非法的 OpenCode 会话 id')
    this.rejectAllPending()
    this.callNames.clear()
    this.sessionId = sessionID.trim()
  }

  async run(text: string): Promise<{ success: boolean; message: string; error?: string }> {
    if (this.closed) return { success: false, message: '', error: '助手未启动' }
    if (this.busy) return { success: false, message: '', error: '已有 Agent 任务在执行，请等待完成' }
    if (!this.sessionId) return { success: false, message: '', error: 'OpenCode 会话不可用，请重新启动助手' }

    this.busy = true
    const ac = new AbortController()
    this.currentAbort = ac
    try {
      const outcome = await runSession(this.client, {
        sessionID: this.sessionId,
        signal: ac.signal,
        timeoutMs: this.timeoutMs,
        start: () => this.client.prompt(this.sessionId, text),
        onEvent: (event) => this.handleEvent(event),
      })
      return { success: outcome.success, message: outcome.text, error: outcome.error }
    } catch (e) {
      return { success: false, message: '', error: errorMessage(e) }
    } finally {
      this.busy = false
      this.currentAbort = null
      this.callNames.clear()
      this.rejectAllPending('reject')
    }
  }

  /** 单次纯文本推理（定时任务的 runLlmTask）：临时会话，不污染当前对话 */
  async call(prompt: string): Promise<{ ok: boolean; text?: string; error?: string }> {
    let tempID = ''
    try {
      const session = await this.client.createSession({
        location: { directory: this.workingDir },
        model: this.activeRef(),
        title: 'DevWorkbench 单次推理',
        metadata: { devworkbench: 'assistant-once' },
        // 与桥接一致：全 deny + 放行 read（deny read 会触发免费额度 429）
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'read', resource: '*', effect: 'allow' },
        ],
      })
      tempID = session.id
      const outcome = await runSession(this.client, {
        sessionID: tempID,
        timeoutMs: this.timeoutMs,
        start: () => this.client.prompt(tempID, prompt),
      })
      return outcome.success
        ? { ok: true, text: outcome.text }
        : { ok: false, error: outcome.error ?? '模型返回错误' }
    } catch (e) {
      return { ok: false, error: errorMessage(e) }
    } finally {
      if (tempID) void this.client.deleteSession(tempID).catch(() => undefined)
    }
  }

  /** 渲染端审批墙回传；返回 false 表示这个 id 不属于本 runner */
  respondApproval(id: string, approved: boolean): boolean {
    const pending = this.pendingPermissions.get(id)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingPermissions.delete(id)
    pending.resolve(approved ? 'once' : 'reject')
    return true
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rejectAllPending('reject')
    this.currentAbort?.abort()
    const sessionID = this.sessionId
    this.sessionId = ''
    if (sessionID) {
      await this.client.interrupt(sessionID).catch(() => undefined)
      await this.client.deleteSession(sessionID).catch(() => undefined)
    }
  }

  // ---------- 事件映射 ----------

  private handleEvent(event: OpencodeEvent): void {
    const data = event.data ?? {}
    switch (event.type) {
      case 'session.text.delta': {
        const delta = typeof data.delta === 'string' ? data.delta : ''
        if (delta) this.emit({ kind: 'assistantStreamDelta', content: delta })
        return
      }
      case 'session.reasoning.delta': {
        const delta = typeof data.delta === 'string' ? data.delta : ''
        if (delta) this.emit({ kind: 'reasoningDelta', content: delta })
        return
      }
      case 'session.tool.input.started': {
        const id = typeof data.id === 'string' ? data.id : ''
        const name = typeof data.name === 'string' ? data.name : ''
        if (id && name) this.callNames.set(id, name)
        return
      }
      case 'session.tool.called': {
        const id = typeof data.id === 'string' ? data.id : ''
        const name = this.callNames.get(id) ?? 'tool'
        const args = data.input ?? {}
        this.emit({
          kind: 'toolCall',
          call: { function: { name, arguments: JSON.stringify(args) } },
        })
        return
      }
      case 'session.tool.success': {
        const id = typeof data.id === 'string' ? data.id : ''
        this.emit({
          kind: 'toolResult',
          name: this.callNames.get(id) ?? 'tool',
          result: { success: true, content: joinContent(data.content) },
        })
        return
      }
      case 'session.tool.failed': {
        const id = typeof data.id === 'string' ? data.id : ''
        const detail = joinContent(data.content) || textOf(data.error) || textOf(data.message) || '工具执行失败'
        this.emit({
          kind: 'toolResult',
          name: this.callNames.get(id) ?? 'tool',
          result: { success: false, content: detail },
        })
        return
      }
      case 'permission.asked': {
        void this.handlePermission(data)
        return
      }
      case 'session.step.ended': {
        const tokens = data.tokens as { input?: number; output?: number } | undefined
        if (!tokens) return
        const cost = typeof data.cost === 'number' ? data.cost : 0
        this.emit({
          kind: 'status',
          content: `本轮完成 · tokens ${tokens.input ?? '?'} → ${tokens.output ?? '?'}${cost === 0 ? ' · 免费' : ''}`,
        })
        return
      }
      default:
        return
    }
  }

  private async handlePermission(data: Record<string, unknown>): Promise<void> {
    const requestID = typeof data.id === 'string' ? data.id : ''
    const action = typeof data.action === 'string' ? data.action : 'tool'
    if (!requestID) return
    const resources = Array.isArray(data.resources)
      ? data.resources.filter((r): r is string => typeof r === 'string')
      : []

    // 1) 权限清单里被禁用的动作：直接拒绝（read 走 ask 兜底，语义等同）
    if (this.disabledActions.has(action)) {
      this.emit({ kind: 'status', content: `已按权限清单拒绝 ${action} 调用` })
      await this.reply(requestID, 'reject')
      return
    }

    // 2) 审批墙关闭：自动放行
    if (!this.approvalEnabled) {
      await this.reply(requestID, 'once')
      return
    }

    // 3) 审批墙开启：广播到渲染端等待用户决定（超时默认拒绝）
    const id = `approval-oc-${++this.approvalSeq}`
    const decision = await new Promise<'once' | 'reject'>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(id)
        this.emit({ kind: 'approvalTimeout', id })
        resolve('reject')
      }, APPROVAL_TIMEOUT_SECONDS * 1000)
      timer.unref?.()
      this.pendingPermissions.set(id, { resolve, timer })
      this.emit({
        kind: 'approvalRequest',
        id,
        scope: `tool:${action}${resources.length > 0 ? ` ${resources.join(' ').slice(0, 160)}` : ''}`,
        requirement: {
          approvalType: 'one-time',
          dangerThreshold: 'medium',
          validitySeconds: APPROVAL_TIMEOUT_SECONDS,
        },
      })
    })
    await this.reply(requestID, decision)
  }

  private async reply(requestID: string, decision: 'once' | 'reject'): Promise<void> {
    if (!this.sessionId) return
    await this.client.replyPermission(this.sessionId, requestID, decision).catch((e) => {
      this.emit({ kind: 'status', content: `审批回传失败：${errorMessage(e)}` })
    })
  }

  private rejectAllPending(decision: 'reject' = 'reject'): void {
    for (const [id, pending] of this.pendingPermissions) {
      clearTimeout(pending.timer)
      pending.resolve(decision)
      this.pendingPermissions.delete(id)
    }
  }
}

function joinContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const text = (part as { text?: unknown }).text
        if (typeof text === 'string') return text
      }
      return ''
    })
    .filter((s) => s.length > 0)
    .join('\n')
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const message = (value as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
