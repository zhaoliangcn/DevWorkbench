/**
 * 工具调用参数 JSON 修复（宿主侧对冲上游缺口）。
 *
 * 模型在长文本字符串里直接输出未转义的 `"`（例如正文含「"拆"字」）或裸换行时，
 * 上游 ensureValidArgsJson 会整体丢弃为 {}，导致 finish 等工具缺参并被反复重试。
 * 这里在流式 toolCallDelta 阶段对累积参数做最小修复：
 * - 字符串值内部无法作为收尾的引号 → 转义
 * - 字符串内裸控制字符（换行/制表等）→ 转义
 * 修复后仍无法解析则原样返回，交由上游既有修复链处理。
 */
export function repairToolArgsJson(json: string): string {
  if (!json || !json.trim()) return json
  if (isPlainJsonObject(json)) return json

  const repaired = escapeInnerQuotes(json)
  if (repaired !== json && isPlainJsonObject(repaired)) return repaired
  return json
}

function isPlainJsonObject(json: string): boolean {
  try {
    const parsed: unknown = JSON.parse(json)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function escapeInnerQuotes(json: string): string {
  const stack: string[] = []
  let out = ''
  let inString = false
  let stringRole: 'key' | 'value' = 'key'
  let escaped = false
  let lastSignificant = ''

  for (let i = 0; i < json.length; i++) {
    const ch = json.charAt(i)

    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
        continue
      }
      if (ch === '\\') {
        out += ch
        escaped = true
        continue
      }
      if (ch === '"') {
        const next = nextNonWhitespace(json, i + 1)
        const closing =
          stringRole === 'key'
            ? next === ':'
            : next === ',' || next === '}' || next === ']' || next === ''
        if (closing) {
          inString = false
          lastSignificant = '"'
          out += ch
        } else {
          out += '\\"'
        }
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
        continue
      }
      out += ch
      continue
    }

    if (ch === '"') {
      const top = stack[stack.length - 1]
      const isKey = top === '{' && (lastSignificant === '{' || lastSignificant === ',')
      stringRole = isKey ? 'key' : 'value'
      inString = true
      escaped = false
      out += ch
      continue
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch)
      lastSignificant = ch
      out += ch
      continue
    }

    if (ch === '}' || ch === ']') {
      stack.pop()
      lastSignificant = ch
      out += ch
      continue
    }

    if (!/\s/.test(ch)) lastSignificant = ch
    out += ch
  }

  return out
}

function nextNonWhitespace(json: string, from: number): string {
  for (let i = from; i < json.length; i++) {
    const ch = json.charAt(i)
    if (!/\s/.test(ch)) return ch
  }
  return ''
}
