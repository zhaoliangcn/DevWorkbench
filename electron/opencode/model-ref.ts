import type { OpencodeModelRef } from './types.js'

/** 未显式写 provider 时的默认值（DevWorkbench 主要接 OpenCode 官方免费模型） */
export const DEFAULT_OPENCODE_PROVIDER = 'opencode'

/**
 * 解析模型引用。约定 `provider/model`，可选 `#variant`：
 *   `opencode/deepseek-v4.1-flash-free`
 *   `opencode/deepseek-v4.1-flash-free#high`
 *   `deepseek-v4.1-flash-free`（补默认 provider）
 */
export function parseModelRef(input: string, fallbackProvider = DEFAULT_OPENCODE_PROVIDER): OpencodeModelRef {
  const raw = (input ?? '').trim()
  if (!raw) throw new Error('模型名称不能为空（格式：provider/model）')

  const hash = raw.indexOf('#')
  const body = hash >= 0 ? raw.slice(0, hash).trim() : raw
  const variant = hash >= 0 ? raw.slice(hash + 1).trim() : ''

  const slash = body.indexOf('/')
  if (slash < 0) {
    if (!body) throw new Error(`模型名称不合法: ${input}`)
    return variant ? { providerID: fallbackProvider, id: body, variant } : { providerID: fallbackProvider, id: body }
  }

  const providerID = body.slice(0, slash).trim()
  const id = body.slice(slash + 1).trim()
  if (!providerID || !id) throw new Error(`模型名称不合法: ${input}（格式：provider/model）`)
  return variant ? { providerID, id, variant } : { providerID, id }
}

/** 还原成配置里保存的字符串形式 */
export function formatModelRef(ref: OpencodeModelRef): string {
  const base = `${ref.providerID}/${ref.id}`
  return ref.variant ? `${base}#${ref.variant}` : base
}

/** 稳定键（用于去重/比较，忽略顺序无关的空白） */
export function modelRefKey(ref: OpencodeModelRef): string {
  return formatModelRef({ providerID: ref.providerID.trim(), id: ref.id.trim(), variant: ref.variant?.trim() || undefined })
}
