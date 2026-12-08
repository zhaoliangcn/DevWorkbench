import type { OpencodePermissionRule } from './types.js'

/**
 * DevWorkbench 权限清单 → OpenCode 会话权限规则。
 *
 * 关键约束（实测，见 docs/opencode-free-models-plan.md §2.4.1）：
 * **绝不能 deny `read`** —— OpenCode 内部要用 read 读取上下文/配置，拒绝 read 会让
 * 免费模型的请求直接失败并伪装成 `429 Free usage limit reached`。
 * 因此 read 的“禁用”降级为 `ask` + Runner 自动 reject（行为等价，额度不受影响）。
 */

/** OpenCode 侧的 action 名（用于设置页展示与规则生成） */
export const OPENCODE_ACTIONS = [
  'shell',
  'edit',
  'write',
  'patch',
  'read',
  'glob',
  'grep',
  'list',
  'task',
  'webfetch',
  'browser',
  'question',
  'todowrite',
  'skill',
] as const

/** DevWorkbench 工具名 → OpenCode action（未列出的按同名映射） */
const TOOL_TO_ACTIONS: Record<string, string[]> = {
  exec_command: ['shell'],
  run_hook: ['shell'],
  write_file: ['write', 'edit', 'patch'],
  edit_file: ['edit', 'write', 'patch'],
  read_file: ['read'],
  list_dir: ['list'],
  glob: ['glob'],
  grep: ['grep'],
  web_fetch: ['webfetch'],
  task: ['task'],
}

/** 审批墙开启时，除清单外还需要人工确认的动作 */
const DANGEROUS_ACTIONS = ['shell', 'write', 'edit', 'patch', 'task', 'webfetch']

/** 不能 deny、只能 ask + 自动拒绝的动作 */
const ASK_ONLY_ACTIONS = new Set(['read'])

export function actionsForTools(tools: string[]): Set<string> {
  const out = new Set<string>()
  for (const raw of tools ?? []) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) continue
    for (const action of TOOL_TO_ACTIONS[name] ?? [name]) out.add(action)
  }
  return out
}

/**
 * 生成会话权限规则（空数组 = 全部按 agent 默认，即放行）。
 * 注意规则只收紧、不放宽：不生成 `allow`，避免覆盖 agent 自身的保护规则。
 *
 * `ask` 规则与审批墙开关无关：会话创建时一律登记，运行时关闭审批墙时由 Runner
 * 自动回 `once` 放行 —— 这样 UI 上热切换审批开关立即生效（OpenCode 不支持改已有会话的权限）。
 */
export function buildPermissionRules(
  disabledTools: string[],
  needsApprovalTools: string[],
): OpencodePermissionRule[] {
  const rules: OpencodePermissionRule[] = []
  const denied = new Set<string>()

  for (const action of actionsForTools(disabledTools)) {
    const askOnly = ASK_ONLY_ACTIONS.has(action)
    rules.push({ action, resource: '*', effect: askOnly ? 'ask' : 'deny' })
    if (!askOnly) denied.add(action)
  }

  const asked = new Set<string>(DANGEROUS_ACTIONS)
  for (const action of actionsForTools(needsApprovalTools)) asked.add(action)

  for (const action of asked) {
    if (denied.has(action)) continue
    if (rules.some((r) => r.action === action && r.effect === 'ask')) continue
    rules.push({ action, resource: '*', effect: 'ask' })
  }

  return rules
}

/** Runner 需要“看到就拒绝”的动作集合（disabled，含 read 的 ask 兜底） */
export function autoRejectActions(disabledTools: string[]): Set<string> {
  return actionsForTools(disabledTools)
}
