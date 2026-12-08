import type { OpencodeClient } from './client.js'
import { OpencodeError } from './client.js'
import type { OpencodeEvent, OpencodeMessage } from './types.js'

/**
 * 一次会话回合（run）的生命周期管理。
 *
 * OpenCode 的一次 `POST /prompt` 是异步的：接口立刻返回 204，真正的过程通过
 * `/api/event` 全局 SSE 推送。这里的职责是：
 *   1. 先订阅事件流（避免漏掉首屏 delta），就绪后再发 prompt
 *   2. 按 `data.sessionID` 过滤（事件流是全局的，同机可能有别的会话）
 *   3. 用 `session.execution.succeeded|failed|interrupted` 判定结束
 *   4. 最终文本从 `/message` 读取，**不**依赖 delta 拼接（delta 有分片/重复风险）
 *   5. 超时/断流/中断时对账：读一次消息列表，尽量把已产出的文本交回调用方
 */

/** 订阅的事件类型清单（不含无关的 server.* 与插件自定义事件） */
export const RUN_EVENT_TYPES = [
  'session.execution.started',
  'session.text.delta',
  'session.text.ended',
  'session.reasoning.delta',
  'session.tool.input.started',
  'session.tool.input.ended',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'permission.asked',
  'permission.replied',
  'session.step.ended',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
] as const

/** 事件流就绪的兜底等待：握手帧不一定存在，等不到就直接开始 */
const READY_FALLBACK_MS = 1000

export interface RunSessionOptions {
  /** 会话 id（createSession 的返回值） */
  sessionID: string
  /** 事件流就绪后执行；通常是 POST /prompt */
  start: () => Promise<void>
  /** 逐条回调（已按 sessionID 过滤），用于流式转发 */
  onEvent?: (event: OpencodeEvent) => void
  /** 外部取消（停止按钮）：会关闭事件流，但不会自动 interrupt 会话 */
  signal?: AbortSignal
  /** 覆盖订阅的事件类型 */
  types?: readonly string[]
  /** 事件流就绪等待上限 */
  readyTimeoutMs?: number
  /** 整轮超时；超时会 interrupt 会话并返回失败（0/未传表示不限） */
  timeoutMs?: number
}

export interface RunOutcome {
  success: boolean
  /** 最终回答文本（失败时可能是已完成的部分） */
  text: string
  error?: string
  interrupted?: boolean
  /** 是否因整轮超时而结束 */
  timedOut?: boolean
}

/**
 * 跑完一个会话回合。
 *
 * 注意：`start` 抛错会向上传播（prompt 本身失败，属于调用方问题）；
 * 订阅本身失败且尚未 `start` 时也向上传播（认证/网络错误应立即暴露）。
 */
export async function runSession(client: OpencodeClient, options: RunSessionOptions): Promise<RunOutcome> {
  const { sessionID } = options
  const types = options.types ?? RUN_EVENT_TYPES
  const readyMs = Math.max(0, options.readyTimeoutMs ?? READY_FALLBACK_MS)
  const timeoutMs = options.timeoutMs ?? 0

  const ac = new AbortController()
  const onOuterAbort = () => ac.abort()
  if (options.signal) {
    if (options.signal.aborted) ac.abort()
    else options.signal.addEventListener('abort', onOuterAbort, { once: true })
  }

  let timedOut = false
  const deadline =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          ac.abort()
          // 别把会话留在后台空转；失败与否由下面的对账决定
          void client.interrupt(sessionID).catch(() => undefined)
        }, timeoutMs)
      : null
  deadline?.unref?.()

  const iterator = client.subscribe([...types], ac.signal)[Symbol.asyncIterator]()

  // 同一时刻只允许一个 pending next()：ready 阶段的 race 超时不取消底层读取，
  // 继续复用同一个 Promise，避免 "Generator is already running"。
  let pending: Promise<IteratorResult<OpencodeEvent>> | null = null
  const pull = (): Promise<IteratorResult<OpencodeEvent>> => {
    if (!pending) {
      const p = iterator.next()
      pending = p
      const clear = () => {
        if (pending === p) pending = null
      }
      p.then(clear, clear)
    }
    return pending
  }

  const decide = (event: OpencodeEvent): RunOutcome | null => {
    const sid = event.data?.sessionID
    // 事件流是全局的；没有 sessionID 的是服务级事件（server.connected 等），只当作握手
    if (typeof sid !== 'string' || sid !== sessionID) return null
    options.onEvent?.(event)
    if (event.type === 'session.execution.succeeded') return { success: true, text: '' }
    if (event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted') {
      return {
        success: false,
        text: '',
        interrupted: event.type === 'session.execution.interrupted',
        error: describeFailure(event),
      }
    }
    return null
  }

  let outcome: RunOutcome | null = null
  let started = false
  let streamError: unknown = null
  try {
    const first = await raceTimeout(pull(), readyMs)
    if (!first.timedOut && !first.value.done) outcome = decide(first.value.value)
    if (!outcome) {
      await options.start()
      started = true
      while (!outcome) {
        const next = await pull()
        if (next.done) break
        outcome = decide(next.value)
      }
    }
  } catch (e) {
    // 还没 start 就失败：订阅都建不起来（401/网络），让调用方拿到原始错误
    if (!started) {
      if (deadline) clearTimeout(deadline)
      options.signal?.removeEventListener('abort', onOuterAbort)
      ac.abort()
      throw e
    }
    streamError = e
  } finally {
    if (deadline) clearTimeout(deadline)
    options.signal?.removeEventListener('abort', onOuterAbort)
    ac.abort()
    try {
      await iterator.return?.(undefined)
    } catch {
      // 流已因 abort 关闭
    }
  }

  // 对账：无论成功、超时还是断流，最终文本都以 /message 为准
  const messages = await client.messages(sessionID).catch(() => [] as OpencodeMessage[])
  const text = extractAssistantText(messages)

  if (timedOut) {
    return { success: false, text, timedOut: true, error: `等待 OpenCode 响应超时（${formatDuration(timeoutMs)}）` }
  }
  if (outcome) return { ...outcome, text }

  if (streamError) {
    const detail = streamError instanceof Error ? streamError.message : String(streamError)
    return { success: false, text, error: `OpenCode 事件流中断：${detail}` }
  }

  // 事件流正常结束但没有完成事件：用消息列表判断
  const messageError = extractAssistantError(messages)
  if (messageError) return { success: false, text, error: messageError }
  if (text.trim()) return { success: true, text }
  return { success: false, text, error: 'OpenCode 未返回任何内容' }
}

/** 从消息列表取最后一条 assistant 的正文（delta 拼接不可靠，只作为兜底） */
export function extractAssistantText(messages: OpencodeMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.type !== 'assistant') continue
    const parts = Array.isArray(message.content) ? message.content : []
    const text = parts
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('')
    if (text.trim()) return text
    if (typeof message.text === 'string' && message.text.trim()) return message.text
  }
  return ''
}

/** 取最后一条 assistant 消息上的错误描述 */
export function extractAssistantError(messages: OpencodeMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.type !== 'assistant' || !message.error) continue
    const { message: msg, name } = message.error
    const detail = msg?.trim() || name?.trim()
    if (detail) return detail
  }
  return undefined
}

/** 拒绝超时的 Promise（`timeoutMs` 为 0 时原样返回） */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message = 'OpenCode 操作超时'): Promise<T> {
  if (!(timeoutMs > 0)) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

type RaceResult<T> = { timedOut: true } | { timedOut: false; value: T }

async function raceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<RaceResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const fallback = new Promise<RaceResult<T>>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([promise.then((value) => ({ timedOut: false as const, value })), fallback])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function describeFailure(event: OpencodeEvent): string {
  const data = event.data ?? {}
  const error = data.error as { message?: unknown; name?: unknown } | undefined
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message
  if (error && typeof error.name === 'string' && error.name.trim()) return error.name
  for (const key of ['message', 'reason', 'detail'] as const) {
    const value = data[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return event.type === 'session.execution.interrupted' ? '执行被中断' : 'OpenCode 执行失败'
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`
}

/** 便于上层判断：是否是 OpenCode 侧的认证/配置类错误（不重试） */
export function isFatalOpencodeError(error: unknown): boolean {
  if (!(error instanceof OpencodeError)) return false
  return error.status === 401 || error.status === 403 || error.tag === 'config'
}
