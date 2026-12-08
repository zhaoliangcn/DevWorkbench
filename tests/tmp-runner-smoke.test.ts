// 临时冒烟测试（验证后删除）：OpencodeRunner 工具调用 + 审批墙链路
import { describe, it, expect } from 'vitest'
import { OpencodeRunner } from '../electron/opencode/runner'

const MODEL = { name: 'free', model: 'opencode/deepseek-v4.1-flash-free' }

describe('opencode runner smoke', () => {
  it('审批墙：shell 触发 approvalRequest，批准后执行成功', async () => {
    const events: { kind?: string; content?: string; name?: string; id?: string; scope?: string }[] = []
    const runner = await OpencodeRunner.create({
      workingDir: process.cwd(),
      models: [MODEL],
      approvalEnabled: true,
      disabledTools: ['run_hook'],
      needsApprovalTools: ['write_file', 'edit_file'],
      timeoutMs: 120_000,
      emit: (e) => {
        const ev = e as { kind?: string; id?: string; scope?: string; content?: string }
        events.push(ev)
        // 收到审批请求后立即批准
        if (ev.kind === 'approvalRequest' && ev.id) {
          setTimeout(() => runner.respondApproval(ev.id as string, true), 50)
        }
      },
    })

    try {
      const r = await runner.run('运行 shell 命令：echo oc-runner-ok，然后告诉我输出。')
      console.log('[runner] events:', events.map((e) => e.kind).join(','))
      console.log('[runner] approval scopes:', events.filter((e) => e.kind === 'approvalRequest').map((e) => e.scope))
      console.log('[runner] result:', r.success, JSON.stringify(r.message).slice(0, 200), r.error ?? '')
      expect(events.some((e) => e.kind === 'approvalRequest')).toBe(true)
      expect(events.some((e) => e.kind === 'toolCall')).toBe(true)
      expect(r.success).toBe(true)
    } finally {
      await runner.close()
    }
  }, 180_000)

  it('禁用 shell：自动拒绝且不阻塞', async () => {
    const events: { kind?: string; content?: string }[] = []
    const runner = await OpencodeRunner.create({
      workingDir: process.cwd(),
      models: [MODEL],
      approvalEnabled: false,
      disabledTools: ['exec_command', 'run_hook'],
      timeoutMs: 120_000,
      emit: (e) => events.push(e as { kind?: string; content?: string }),
    })
    try {
      const r = await runner.run('用 shell 运行 echo should-not-run。如果做不到就直接回答“无法执行”。')
      console.log('[runner2] statuses:', events.filter((e) => e.kind === 'status').map((e) => e.content))
      console.log('[runner2] result:', r.success, JSON.stringify(r.message).slice(0, 160), r.error ?? '')
      expect(r.success).toBe(true)
    } finally {
      await runner.close()
    }
  }, 180_000)
})
