/**
 * OpenAI messages → OpenCode session prompt 的合并逻辑（纯函数）。
 *
 * OpenCode 的 `/api/session/{id}/prompt` 只接受单段 `text`，没有 messages 数组；
 * 桥接层把 system/多轮对话折叠成一段带角色标记的文本，并做长度裁剪。
 */

export interface BridgeChatMessage {
  role?: string
  content?: unknown
}

export interface BuildPromptOptions {
  /** 保留的最大消息条数（不含 system） */
  maxMessages?: number
  /** 合并后的最大字符数（粗略 token 预算：约 4 chars/token） */
  maxChars?: number
}

export const BRIDGE_INSTRUCTION = '只输出最终结果，不要解释过程，不要调用任何工具。'

const DEFAULT_MAX_MESSAGES = 20
const DEFAULT_MAX_CHARS = 48_000
const TRUNCATED_MARK = '…（更早的对话已省略）…'

/** 兼容 string / 多模态 parts（只取 text 部分） */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .filter((s) => s.length > 0)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text
  }
  return content == null ? '' : String(content)
}

export function buildBridgePrompt(
  messages: BridgeChatMessage[],
  options: BuildPromptOptions = {},
): string {
  const maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_MAX_MESSAGES)
  const maxChars = Math.max(1000, options.maxChars ?? DEFAULT_MAX_CHARS)

  const systems: string[] = []
  const turns: { role: string; text: string }[] = []

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const text = contentToText(message.content).trim()
    if (!text) continue
    const role = (message.role ?? 'user').trim().toLowerCase()
    if (role === 'system' || role === 'developer') systems.push(text)
    else turns.push({ role, text })
  }

  let dropped = 0
  let kept = turns
  if (kept.length > maxMessages) {
    dropped += kept.length - maxMessages
    kept = kept.slice(-maxMessages)
  }

  const render = (items: { role: string; text: string }[]) =>
    items.map((t) => `${t.role}: ${t.text}`).join('\n\n')

  let conversation = render(kept)
  while (conversation.length > maxChars && kept.length > 1) {
    kept = kept.slice(1)
    dropped += 1
    conversation = render(kept)
  }
  // 单条仍超限：保留尾部（通常尾部才是本次要处理的正文）
  if (conversation.length > maxChars) {
    conversation = conversation.slice(conversation.length - maxChars)
  }

  const sections: string[] = []
  if (systems.length > 0) sections.push(`[system]\n${systems.join('\n\n')}`)
  sections.push(`[conversation]\n${dropped > 0 ? TRUNCATED_MARK + '\n\n' : ''}${conversation}`)
  sections.push(`[instructions]\n${BRIDGE_INSTRUCTION}`)
  return sections.join('\n\n')
}
