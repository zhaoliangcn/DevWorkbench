import { ipcMain, BrowserWindow, dialog } from 'electron'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
// dev-assistant-ts 的 exports["."].default 指向 CLI 入口 dist/main.js（commander，无 App 导出），
// 而 types 指向 dist/app.d.ts —— 包内 types 与运行时入口不一致。
// 这里绕过 exports 映射，按相对路径直接加载真实 ESM 模块 dist/app.js
// （源码与 dist-electron 产物同层级深度，相对路径两侧一致）。
import { App, type AppOptions } from '../../node_modules/dev-assistant-ts/dist/app.js'
import { SessionStore } from '../../node_modules/dev-assistant-ts/dist/persist/session-store.js'
import { getVaultPath } from './vault.js'
import { registerToolboxTools, TOOLBOX_TOOL_NAMES } from './assistant-tools.js'
import { registerKnowledgeTools } from './knowledge-tools.js'
import { findOutsidePath } from './assistant-path-guard.js'
import { repairToolArgsJson } from './assistant-tool-args.js'
import { approveRoot } from './explorer.js'

/**
 * AI 助手 IPC（assistant:* 命名空间，对齐设计文档 Phase 6 + 附录 B/C）。
 *
 * 切片 B：改用核心 App（dev-assistant-ts 根导出）替代 embed 门面，
 * 因 embed 未暴露 ToolRegistry；App 公开 readonly tools，启动后经
 * registerToolboxTools 注入工具箱纯函数工具（toolbox_*）。
 *
 * 切片 D：审批桥 —— AppOptions.confirmApproval 注入回调，把 ApprovalManager
 * 的确认请求经 assistant:events 广播 approvalRequest，渲染端「审批墙」
 * 批准/拒绝后经 assistant:approvalResponse 回传；超时默认拒绝。
 * 审批模式运行时切换走 app.approval.setDisabled（assistant:setApprovalMode）。
 *
 * 主进程持有 App 单例（workingDir 固定为知识库 Vault 路径）：
 * - assistant:start(options)   停止旧实例后按新配置启动（幂等重启）
 * - assistant:stop             停止并释放
 * - assistant:status           运行状态
 * - assistant:run(message)     驱动一次 Agent 完整运行（阻塞至完成）
 * - assistant:setModels        模型配置运行时热替换
 * - assistant:switchModel      切换活跃 provider
 * - assistant:setApprovalMode  审批墙开关（热切换，无需重启）
 * - assistant:approvalResponse 审批墙回传（批准/拒绝）
 * - 事件经 assistant:events 广播到所有窗口（渲染进程流式渲染）
 */

export interface AssistantModelInput {
  name: string
  provider: 'openai' | 'openai-compatible' | 'ollama'
  apiUrl: string
  apiKey?: string
  model: string
  temperature?: number
  maxOutputTokens?: number
}

export interface AssistantRunResult {
  success: boolean
  message: string
  error?: string
}

/** 与渲染进程 AssistantStatus 契约保持同形（原 embed 门面 getStatus 结构） */
export interface AssistantStatus {
  running: boolean
  port: number | null
  url: string | null
  sessionId: string | null
  /** 当前会话文件绝对路径（会话管理：历史列表中标记/保护当前会话） */
  sessionFile: string | null
  providerNames: string[]
  activeProvider: string | null
}

export interface AssistantStartInput {
  models: AssistantModelInput[]
  /** 活跃模型名（渲染端选择器）；缺省用 models 首个 */
  activeModel?: string
  schedulerEnabled?: boolean
  approvalEnabled?: boolean
  /** 工作目录（缺省跟随知识库 Vault）；会话/任务存于该目录下 */
  workingDir?: string
  /** 追加禁用的工具名（在默认安全裁剪之上） */
  extraDisabledTools?: string[]
  /** 注入的工具箱工具名（缺省注册全部 toolbox_*） */
  extraToolNames?: string[]
  /** 三段式权限清单（切片 E，设计 C.3）：缺省用主进程默认值 */
  policy?: {
    needsApproval?: string[]
    disabled?: string[]
  }
}

/** 嵌入式安全基线：默认裁掉任意命令执行面 + 写类工具强制审批 */
const DEFAULT_DISABLED_TOOLS = ['exec_command', 'run_hook']
const DEFAULT_NEEDS_APPROVAL = ['write_file', 'edit_file']

let app: App | null = null

/** Agent 运行互斥：assistant:run 与 cron runAgentTask 共用，防止并发交错两次会话 */
let runBusy = false

/** 最近一次成功启动的配置（会话管理：session:new / session:resume 以相同配置重建 App） */
let lastStartOptions: AssistantStartInput | null = null

// ---------- 审批桥（切片 D，设计 C.3） ----------

type ConfirmHandler = NonNullable<AppOptions['confirmApproval']>

interface PendingApproval {
  resolve: (approved: boolean) => void
  timer: NodeJS.Timeout
}

const pendingApprovals = new Map<string, PendingApproval>()
let approvalSeq = 0

/**
 * ApprovalManager 的确认回调：把审批请求广播给渲染端审批墙，
 * Promise 挂起直到 assistant:approvalResponse 回传或超时（默认拒绝）。
 */
const confirmApprovalBridge: ConfirmHandler = (requirement, scope) => {
  if (!app) return Promise.resolve(false)
  const id = `approval-${++approvalSeq}`
  return new Promise((resolve) => {
    // 超时默认拒绝：取 requirement.validitySeconds（钳制在 30s~10min），缺省 120s
    const timeoutMs = Math.max(30, Math.min(requirement.validitySeconds || 120, 600)) * 1000
    const timer = setTimeout(() => {
      pendingApprovals.delete(id)
      broadcast({ kind: 'approvalTimeout', id })
      resolve(false)
    }, timeoutMs)
    pendingApprovals.set(id, { resolve, timer })
    broadcast({ kind: 'approvalRequest', id, requirement, scope })
  })
}

/** 技能工具过滤器 setter（随 app 实例重建而更新；app 停止时置 null） */
let setToolFilterImpl: ((names: string[] | null) => void) | null = null

/**
 * 文件工具路径守卫（宿主侧对冲上游围栏缺口）：包装 execute 最内层，
 * 按参数拦截越出 workingDir 的文件路径。模型输出不可信（提示词注入可来自
 * 被读取的文件），上游修复发布前此守卫独立生效；上游修复后仍保留双保险。
 */
function installPathGuard(tools: App['tools'], workingDir: string) {
  const original = tools.execute.bind(tools)
  type ExecParams = Parameters<App['tools']['execute']>
  type ExecReturn = Awaited<ReturnType<App['tools']['execute']>>
  const patched = async (name: string, argsJson: string, context: ExecParams[2], approval?: ExecParams[3]): Promise<ExecReturn> => {
    try {
      const parsed = JSON.parse(argsJson) as Record<string, unknown>
      const outside = findOutsidePath(name, parsed, workingDir)
      if (outside) {
        return {
          success: false,
          content: `路径越界: ${outside} 不在助手工作目录内（宿主已拦截；文件工具仅允许访问工作目录之内）`,
          restartRequested: false,
          errorCategory: 'permanent',
        }
      }
    } catch {
      // 参数 JSON 解析失败交给工具自身按缺参报错
    }
    return original(name, argsJson, context, approval)
  }
  ;(tools as { execute: typeof patched }).execute = patched
}

/**
 * 技能预设进阶（切片 H.2）：运行时工具子集过滤。
 * 包装公开的 getToolSchemas（LLM 只见白名单工具）+ execute（执行侧双保险，
 * 同时保证 needsApproval 包装先于过滤判断之外的路径不被绕过）。
 * filter 为 null 时恢复全量。
 */
function installToolFilter(tools: App['tools']) {
  let filter: Set<string> | null = null
  type ExecParams = Parameters<App['tools']['execute']>
  type SchemaParams = Parameters<App['tools']['getToolSchemas']>
  type SchemaReturn = ReturnType<App['tools']['getToolSchemas']>

  const origExecute = tools.execute.bind(tools)
  ;(tools as { execute: (...args: ExecParams) => Promise<Awaited<ReturnType<App['tools']['execute']>>> }).execute =
    async (name, argsJson, context, approval) => {
      if (filter && !filter.has(name)) {
        return {
          success: false,
          content: `当前技能模式仅允许使用工具: ${[...filter].join(', ')}`,
          restartRequested: false,
        }
      }
      return origExecute(name, argsJson, context, approval)
    }

  const origSchemas = tools.getToolSchemas.bind(tools)
  ;(tools as { getToolSchemas: (...args: SchemaParams) => SchemaReturn }).getToolSchemas = (...args) =>
    filter ? origSchemas(...args).filter((s) => filter!.has(s.function.name)) : origSchemas(...args)

  setToolFilterImpl = (names) => {
    filter = names && names.length > 0 ? new Set(names) : null
  }
}

/** 重启/停止时清空所有挂起审批：全部按拒绝处理并广播超时，避免渲染端横幅悬挂 */
function rejectAllPendingApprovals() {
  for (const [id, p] of pendingApprovals) {
    clearTimeout(p.timer)
    pendingApprovals.delete(id)
    broadcast({ kind: 'approvalTimeout', id })
    p.resolve(false)
  }
}

/**
 * 三段式权限清单（切片 E，设计 C.3）：对 needs-approval 名单内的工具做
 * 实例级 execute 包装，执行前强制过审批桥。
 *
 * 不走 registry.register 替换 handler —— ToolRegistry 禁止重复注册且无替换
 * API；这里在公开的 execute 入口外层包一层，对内置与注入工具统一生效。
 * 审批总开关关闭（ApprovalManager disabled）时直接放行，与切片 D 语义一致。
 */
function enforceNeedsApproval(
  tools: App['tools'],
  needsApproval: string[],
  isApprovalEnabled: () => boolean,
) {
  const names = new Set(needsApproval)
  if (names.size === 0) return
  const original = tools.execute.bind(tools)
  type ExecParams = Parameters<App['tools']['execute']>
  const patched = async (
    name: string,
    argsJson: string,
    context: ExecParams[2],
    approval?: ExecParams[3],
  ) => {
    if (names.has(name) && isApprovalEnabled()) {
      const approved = await confirmApprovalBridge(
        {
          approvalType: 'one-time',
          dangerThreshold: 'medium',
          requiresUserConfirmation: true,
          validitySeconds: 120,
          scope: 'file',
        },
        `tool:${name}`,
      )
      if (!approved) {
        return { success: false, content: `用户在审批墙拒绝了工具 ${name} 的执行`, restartRequested: false }
      }
    }
    return original(name, argsJson, context, approval)
  }
  ;(tools as { execute: typeof patched }).execute = patched
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * LLM 调用可见化（修 2）：包装 provider 层 chat/chatStream 与 client 层 callStream，
 * 把静默重试/故障转移/首响应耗时广播成 status 事件。
 * 背景：429/5xx 指数退避（2s→…→最长 120s）与 provider 间转移只进 pino stdout，
 * 渲染端表现为「发送后长时间无响应」却无从得知原因。
 * providers 为 LlmClient 私有字段，运行时经类型断言访问；每次 replaceLlm 换新
 * client 后需重新安装。
 */
function installLlmVisibility(instance: App) {
  const client = instance.llm as unknown as {
    providers: Array<{
      name: string
      chat: (...args: unknown[]) => Promise<unknown>
      /** async generator：调用返回生成器，错误在迭代期抛出 */
      chatStream: (...args: unknown[]) => AsyncGenerator<unknown>
    }>
    activeConfig: () => { name: string } | undefined
    callStream: (...args: unknown[]) => Promise<AsyncGenerator<unknown>>
  }
  // provider 层：每次尝试（含重试）失败均可见。流式错误在生成器迭代期抛出，
  // 必须包生成器本体（yield* 再抛出），不能只包调用返回值
  for (const p of client.providers ?? []) {
    const origChat = p.chat.bind(p)
    p.chat = async (...args) => {
      try {
        return await origChat(...args)
      } catch (e) {
        broadcast({ kind: 'status', content: `⚠ LLM 调用失败（${p.name}）：${errMessage(e)} —— 将自动重试/故障转移` })
        throw e
      }
    }
    const origStream = p.chatStream.bind(p)
    p.chatStream = (...args) => {
      const gen = origStream(...args)
      return (async function* () {
        try {
          yield* gen
        } catch (e) {
          broadcast({ kind: 'status', content: `⚠ LLM 流式调用失败（${p.name}）：${errMessage(e)} —— 将自动重试/故障转移` })
          throw e
        }
      })()
    }
  }
  // client 层：首响应耗时（TTFB 含重试/转移等待），区分「连接慢」与「生成慢」；
  // callStream 在产出首个事件后才 resolve，此时读 activeConfig 已是故障转移后的生效 provider
  const origCallStream = client.callStream.bind(client)
  client.callStream = async (...args) => {
    const t0 = Date.now()
    const gen = await origCallStream(...args)
    const name = client.activeConfig()?.name ?? '?'
    broadcast({ kind: 'status', content: `LLM 已响应（${name}，首响应 ${((Date.now() - t0) / 1000).toFixed(1)}s）` })
    return gen
  }
}

/**
 * 工具参数 JSON 修复：在流式 toolCallDelta 阶段修复字符串值内未转义的引号/裸控制字符。
 * 上游 ensureValidArgsJson 遇到此类非法 JSON 会整体丢弃为 {}，finish 等工具因此缺参并反复重试。
 */
function installToolArgsRepair(instance: App) {
  const client = instance.llm as unknown as {
    callStream: (...args: unknown[]) => Promise<AsyncGenerator<unknown>>
  }
  const origCallStream = client.callStream.bind(client)
  client.callStream = async (...args) => {
    const gen = await origCallStream(...args)
    return (async function* () {
      for await (const event of gen) {
        const delta = event as {
          kind?: string
          call?: { function?: { name?: string; arguments?: string } }
        }
        const argsJson = delta.call?.function?.arguments
        if (delta.kind === 'toolCallDelta' && typeof argsJson === 'string') {
          const fixed = repairToolArgsJson(argsJson)
          if (fixed !== argsJson) {
            yield {
              ...delta,
              call: { ...delta.call, function: { ...delta.call?.function, arguments: fixed } },
            }
            continue
          }
        }
        yield event
      }
    })()
  }
}

/**
 * 工作目录解析：显式设置优先（须存在且为目录），否则跟随知识库 Vault。
 * 会话存储（.dev-assistant-store）与 Agent 的文件操作均以此目录为根。
 */
async function resolveWorkingDir(
  explicit?: string
): Promise<{ dir: string | null; error?: string }> {
  const candidate = explicit?.trim() || getVaultPath() || ''
  if (!candidate) return { dir: null, error: '未设置工作目录，且尚未选择知识库文件夹' }
  try {
    const st = await fsp.stat(candidate)
    if (!st.isDirectory()) return { dir: null, error: `工作目录不是文件夹: ${candidate}` }
  } catch {
    return { dir: null, error: `工作目录不存在: ${candidate}` }
  }
  return { dir: candidate }
}

function broadcast(e: unknown) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send('assistant:events', e)
  }
}

function currentStatus(): AssistantStatus {
  return {
    running: app !== null,
    port: null,
    url: null,
    sessionId: app?.sessionId ?? null,
    sessionFile: app ? app.sessionStore.getFilePath() : null,
    providerNames: app ? app.llm.providerNames() : [],
    activeProvider: app ? (app.llm.activeConfig()?.name ?? null) : null,
  }
}

/**
 * 按配置组装并启动 App（会话管理：start / session:new / session:resume 共用）。
 * resumeFile 传入时由上游 App.create 恢复会话：续写既有轨迹文件并回放历史事件重建上下文。
 */
async function launchApp(options: AssistantStartInput, resumeFile?: string): Promise<App> {
  const working = await resolveWorkingDir(options.workingDir)
  if (!working.dir) {
    throw new Error(working.error ?? '工作目录不可用')
  }
  // 三段式清单：默认基线是下限而非默认值 —— 渲染端传 policy 只能在其上叠加收紧，
  // 不能清空基线重新启用 exec_command / run_hook（防渲染端越权降级）
  const disabledTools = [
    ...new Set([
      ...DEFAULT_DISABLED_TOOLS,
      ...(Array.isArray(options.policy?.disabled) ? options.policy!.disabled! : []),
      ...(Array.isArray(options.extraDisabledTools) ? options.extraDisabledTools : []),
    ]),
  ]
  const next = await App.create({
    workingDir: working.dir,
    models: options.models,
    approvalEnabled: options.approvalEnabled ?? false,
    schedulerEnabled: options.schedulerEnabled ?? true,
    disabledTools,
    confirmApproval: confirmApprovalBridge,
    resumeFile,
    // hooks 定义来自 workingDir 内模型可写的 .dev-assistant-hooks.toml，自动执行
    // 不经审批管线（上游 P0）：嵌入场景一律关闭，技能/定时任务走宿主自有机制
    hooksEnabled: false,
  })
  // 活跃模型（修 3）：LlmClient 构造默认 activeIdx=0（永远先打 models 首个配置），
  // 渲染端选择的活跃模型此前从未传入 —— 显式指定后首轮调用直达目标 provider，
  // 不再对未启用的配置（如 ollama）白耗重试+转移等待
  if (options.activeModel) next.llm.setActiveByName(options.activeModel)
  // 包装顺序：路径守卫最内层（先包原实现），其后技能过滤器、审批包装依次叠加
  installPathGuard(next.tools, working.dir)
  // LLM 调用可见化（修 2）：重试/故障转移/首响应耗时广播到渲染端
  installLlmVisibility(next)
  // 工具参数修复：必须在 Agent 消费流之前包装 callStream
  installToolArgsRepair(next)
  // 工具箱纯函数工具注入（缺省全部 toolbox_*）；先装技能过滤器再装审批包装
  installToolFilter(next.tools)
  registerToolboxTools(next.tools, options.extraToolNames ?? [...TOOLBOX_TOOL_NAMES])
  // 知识库工具（C.5 进阶版）：Agent 可按路径读取钉选笔记全文
  registerKnowledgeTools(next.tools)
  // needs-approval 清单：执行前强制审批（审批总开关开启时）；基线同样只增不减
  enforceNeedsApproval(
    next.tools,
    [
      ...new Set([
        ...DEFAULT_NEEDS_APPROVAL,
        ...(Array.isArray(options.policy?.needsApproval) ? options.policy!.needsApproval! : []),
      ]),
    ],
    () => !next.approval.isDisabled(),
  )
  next.setOnEvent(broadcast)
  return next
}

function registerAssistantIpc() {
  ipcMain.handle(
    'assistant:start',
    async (_event, options: AssistantStartInput): Promise<{ success: boolean; error?: string; status: AssistantStatus | null }> => {
      const opts = options ?? ({} as AssistantStartInput)
      // 先校验配置再关旧实例：启动失败不影响运行中的助手
      const working = await resolveWorkingDir(opts.workingDir)
      if (!working.dir) {
        return { success: false, error: working.error, status: null }
      }
      if (!Array.isArray(opts.models) || opts.models.length === 0) {
        return { success: false, error: '未配置任何模型', status: null }
      }
      try {
        if (app) {
          await app.close() // 幂等：支持设置变更后重启
          app = null
        }
        rejectAllPendingApprovals()
        app = await launchApp(opts)
        lastStartOptions = opts
        return { success: true, status: currentStatus() }
      } catch (e) {
        return { success: false, error: errMessage(e), status: null }
      }
    },
  )

  // ---------- 会话管理：新建 / 恢复（以最近一次启动配置重建 App） ----------

  ipcMain.handle('assistant:session:new', async (): Promise<{ success: boolean; error?: string; status: AssistantStatus | null }> => {
    if (runBusy) return { success: false, error: 'Agent 正在执行，无法切换会话', status: null }
    if (!lastStartOptions) return { success: false, error: '助手尚未启动过，无可用启动配置', status: null }
    try {
      if (app) {
        await app.close()
        app = null
      }
      rejectAllPendingApprovals()
      app = await launchApp(lastStartOptions)
      return { success: true, status: currentStatus() }
    } catch (e) {
      return { success: false, error: errMessage(e), status: null }
    }
  })

  ipcMain.handle(
    'assistant:session:resume',
    async (_event, file: string): Promise<{ success: boolean; error?: string; status: AssistantStatus | null; replayed?: number }> => {
      if (runBusy) return { success: false, error: 'Agent 正在执行，无法切换会话', status: null }
      if (!lastStartOptions) return { success: false, error: '助手尚未启动过，无可用启动配置', status: null }
      // 会话文件必须位于当前工作目录的 .dev-assistant-store 下（与 history:read 同一校验）
      if (!(await isSafeSessionFile(file, lastStartOptions.workingDir))) {
        return { success: false, error: '非法会话路径', status: null }
      }
      try {
        if (app) {
          await app.close()
          app = null
        }
        rejectAllPendingApprovals()
        const next = await launchApp(lastStartOptions, file)
        // 上游 App.create 已按 resumeFile 自动回放历史事件重建上下文（含工具调用、
        // 以最近一次 context_compression 为起点），宿主侧不再重复回放
        const events = (await SessionStore.readEvents(file)) as Array<Record<string, unknown>>
        const replayed = events.filter(
          (e) => e.type === 'user_message' || e.type === 'assistant_message' || e.type === 'system_message',
        ).length
        app = next
        return { success: true, status: currentStatus(), replayed }
      } catch (e) {
        return { success: false, error: errMessage(e), status: null }
      }
    },
  )

  ipcMain.handle('assistant:stop', async () => {
    try {
      if (app) {
        await app.close()
        app = null
      }
      return { success: true }
    } catch (e) {
      return { success: false, error: errMessage(e) }
    }
  })

  ipcMain.handle('assistant:status', (): AssistantStatus => currentStatus())

  ipcMain.handle('assistant:run', async (_event, message: string): Promise<AssistantRunResult> => {
    if (!app) return { success: false, message: '', error: '助手未启动' }
    if (runBusy) return { success: false, message: '', error: '已有 Agent 任务在执行，请等待完成' }
    runBusy = true
    try {
      const r = await app.run(message)
      return { success: r.success, message: r.message }
    } catch (e) {
      return { success: false, message: '', error: errMessage(e) }
    } finally {
      runBusy = false
    }
  })

  ipcMain.handle('assistant:setModels', async (_event, models: AssistantModelInput[]) => {
    if (!app) return { success: false, error: '助手未启动' }
    try {
      await app.replaceLlm(models)
      // replaceLlm 换了新 LlmClient，重新安装调用可见化包装
      installLlmVisibility(app)
      return { success: true }
    } catch (e) {
      return { success: false, error: errMessage(e) }
    }
  })

  ipcMain.handle('assistant:switchModel', (_event, name: string) => {
    return app ? app.llm.setActiveByName(name) : false
  })

  ipcMain.handle('assistant:providers', () => (app ? app.llm.providerNames() : []))

  // 审批墙：运行时热切换（ApprovalManager.setDisabled，无需重启）
  ipcMain.handle('assistant:setApprovalMode', (_event, enabled: boolean) => {
    if (!app) return { success: false, error: '助手未启动' }
    app.approval.setDisabled(!enabled)
    return { success: true, enabled }
  })

  // 审批墙：渲染端批准/拒绝回传
  ipcMain.handle('assistant:approvalResponse', (_event, id: string, approved: boolean) => {
    const pending = pendingApprovals.get(id)
    if (!pending) return { success: false, error: '审批请求不存在或已过期' }
    clearTimeout(pending.timer)
    pendingApprovals.delete(id)
    pending.resolve(Boolean(approved))
    return { success: true }
  })

  // ---------- 工作目录（附录 B.7 后续改进：助手工作目录可设置） ----------

  ipcMain.handle('assistant:pickWorkingDir', async () => {
    const result = await dialog.showOpenDialog({
      title: '选择 AI 助手工作目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || result.filePaths.length === 0) {
      return { success: true, canceled: true, path: '' }
    }
    const chosen = result.filePaths[0]
    // 与 explorer:pickRoot 同权登记：设置页选的目录同步为左侧文件树根后，explorer:list 才放行
    approveRoot(chosen)
    return { success: true, canceled: false, path: chosen }
  })

  // ---------- 会话历史（切片 F，C.8 dsh 借鉴：Trajectory 事件流查看） ----------

  /** 会话存储目录：dev-assistant-ts SessionStore 约定 workingDir/.dev-assistant-store */
  async function isSafeSessionFile(file: string, workingDir?: string): Promise<boolean> {
    const resolved = await resolveWorkingDir(workingDir)
    if (!resolved.dir) return false
    const storeDir = path.resolve(resolved.dir, '.dev-assistant-store')
    const abs = path.resolve(file)
    return abs.startsWith(storeDir + path.sep) && abs.endsWith('.jsonl')
  }

  ipcMain.handle('assistant:history:list', (_event, workingDir?: string) => {
    try {
      return { success: true, sessions: SessionStore.listSessions(workingDir ?? getVaultPath() ?? '') }
    } catch (e) {
      return { success: false, error: errMessage(e), sessions: [] }
    }
  })

  ipcMain.handle('assistant:history:read', async (_event, file: string, workingDir?: string) => {
    try {
      if (!(await isSafeSessionFile(file, workingDir))) return { success: false, error: '非法会话路径', events: [] }
      return { success: true, events: await SessionStore.readEvents(file) }
    } catch (e) {
      return { success: false, error: errMessage(e), events: [] }
    }
  })

  ipcMain.handle('assistant:history:delete', async (_event, file: string, workingDir?: string) => {
    try {
      if (!(await isSafeSessionFile(file, workingDir))) return { success: false, error: '非法会话路径' }
      SessionStore.deleteSession(file)
      return { success: true }
    } catch (e) {
      return { success: false, error: errMessage(e) }
    }
  })

  // B.3.4 跨会话检索：遍历 trajectory 事件，命中内容片段（每会话 ≤5 条、总共 ≤30 条会话）
  ipcMain.handle('assistant:history:search', async (_event, query: string, workingDir?: string) => {
    try {
      const resolved = await resolveWorkingDir(workingDir)
      if (!resolved.dir) return { success: false, error: resolved.error, results: [] }
      const q = query.trim().toLowerCase()
      if (!q) return { success: true, results: [] }
      const sessions = SessionStore.listSessions(resolved.dir)
      const results: {
        sessionId: string
        file: string
        mtimeMs: number
        hits: { timestamp: string; type: string; snippet: string }[]
      }[] = []
      for (const s of sessions) {
        if (results.length >= 30) break
        const events = (await SessionStore.readEvents(s.file)) as Array<Record<string, unknown>>
        const hits: { timestamp: string; type: string; snippet: string }[] = []
        for (const ev of events) {
          if (hits.length >= 5) break
          const parts = [ev.content, ev.arguments ? JSON.stringify(ev.arguments) : '']
          const text = parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' ')
          if (!text) continue
          const idx = text.toLowerCase().indexOf(q)
          if (idx < 0) continue
          const start = Math.max(0, idx - 40)
          const end = idx + q.length + 40
          hits.push({
            timestamp: typeof ev.timestamp === 'string' ? ev.timestamp : '',
            type: String(ev.type ?? ''),
            snippet: `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`,
          })
        }
        if (hits.length > 0) {
          results.push({ sessionId: s.sessionId, file: s.file, mtimeMs: s.mtimeMs, hits })
        }
      }
      return { success: true, results }
    } catch (e) {
      return { success: false, error: errMessage(e), results: [] }
    }
  })

  // ---------- 技能预设进阶（切片 H.2）：工具清单与运行时工具子集 ----------

  ipcMain.handle('assistant:tools:list', () => {
    return { success: true, names: app ? app.tools.listNames() : [] }
  })

  ipcMain.handle('assistant:setToolFilter', (_event, names: string[] | null) => {
    if (!app) return { success: false, error: '助手未运行' }
    setToolFilterImpl?.(Array.isArray(names) ? names : null)
    return { success: true }
  })
}

/** 应用退出前释放（main.ts before-quit 调用） */
async function stopAssistant() {
  rejectAllPendingApprovals()
  setToolFilterImpl = null
  if (app) {
    await app.close().catch(() => undefined)
    app = null
  }
}

/** 附录 F F.4c：Cron 调度器直触 Agent 任务（绕过 IPC，复用 app.run 上下文与工具授权） */
export async function runAgentTask(prompt: string): Promise<{ ok: boolean; detail: string }> {
  if (!app) return { ok: false, detail: '助手未启动（需在 AI 助手页启动并配置模型）' }
  if (runBusy) return { ok: false, detail: '已有 Agent 任务在执行，本次触发跳过' }
  runBusy = true
  try {
    const r = await app.run(prompt)
    return r.success ? { ok: true, detail: r.message } : { ok: false, detail: r.message || 'Agent 任务执行失败' }
  } catch (e) {
    return { ok: false, detail: errMessage(e) }
  } finally {
    runBusy = false
  }
}

/**
 * 附录 F F.4c：Cron 直触纯 LLM 推理 —— 单次 completion（app.llm.call，不传工具）。
 * 不进 Agent 循环/会话（不污染上下文）、零工具零审批，适合无人值守的定时摘要/写作类任务；
 * 与 Agent 运行可并行（call 无状态，连接池自带并发），故不占 runBusy。
 */
export async function runLlmTask(prompt: string): Promise<{ ok: boolean; detail: string }> {
  if (!app) return { ok: false, detail: '助手未启动（需在 AI 助手页启动并配置模型）' }
  try {
    const r = await app.llm.call([{ role: 'user', content: prompt }])
    if (r.kind === 'text') return { ok: true, detail: r.content }
    if (r.kind === 'error') return { ok: false, detail: r.message || '模型返回错误' }
    return { ok: false, detail: '模型返回工具调用（纯推理不携带工具，不应发生）' }
  } catch (e) {
    return { ok: false, detail: errMessage(e) }
  }
}

export { registerAssistantIpc, stopAssistant }
