/**
 * 极简 SSE 解析器（OpenCode `/api/event` 用）。
 *
 * 不依赖 EventSource：Node 端直接消费 fetch 的 ReadableStream。
 * - 兼容 CRLF
 * - 忽略心跳注释行（`: heartbeat`）
 * - 一个事件可有多行 `data:`，按规范用 `\n` 连接
 * - 纯逻辑（SseParser）+ 流包装（readSseFrames），便于单测
 */

export interface SseFrame {
  event?: string
  id?: string
  data: string
}

export class SseParser {
  private buf = ''

  /** 喂入一段文本，返回本次可完整解析的帧 */
  push(chunk: string): SseFrame[] {
    this.buf = (this.buf + chunk).replace(/\r\n/g, '\n')
    const frames: SseFrame[] = []
    let idx: number
    while ((idx = this.buf.indexOf('\n\n')) >= 0) {
      const raw = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 2)
      const frame = parseFrame(raw)
      if (frame) frames.push(frame)
    }
    return frames
  }

  /** 流结束时冲刷最后一段（可能有未以空行结尾的帧） */
  flush(): SseFrame[] {
    const raw = this.buf.replace(/\s+$/, '')
    this.buf = ''
    if (!raw) return []
    const frame = parseFrame(raw)
    return frame ? [frame] : []
  }
}

function parseFrame(raw: string): SseFrame | null {
  const data: string[] = []
  let event: string | undefined
  let id: string | undefined

  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)

    if (field === 'data') data.push(value)
    else if (field === 'event') event = value
    else if (field === 'id') id = value
    // retry / 未知字段忽略
  }

  if (data.length === 0) return null
  return { event, id, data: data.join('\n') }
}

/** 把 fetch 响应体转成 SSE 帧流；调用方负责 JSON 解析 */
export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parser = new SseParser()

  const onAbort = () => {
    // 主动取消读取，避免 abort 后 reader.read() 挂起
    reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      for (const frame of parser.push(decoder.decode(value, { stream: true }))) yield frame
    }
    for (const frame of parser.push(decoder.decode())) yield frame
    for (const frame of parser.flush()) yield frame
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}
