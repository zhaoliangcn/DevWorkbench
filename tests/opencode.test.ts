// OpenCode 接入层单测：模型引用解析、SSE 解析、prompt 合并、文本提取、错误映射
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_OPENCODE_PROVIDER,
  formatModelRef,
  modelRefKey,
  parseModelRef,
} from '../electron/opencode/model-ref'
import { SseParser } from '../electron/opencode/sse'
import { buildBridgePrompt, contentToText } from '../electron/opencode/prompt'
import { extractAssistantError, extractAssistantText, withTimeout } from '../electron/opencode/run'
import { OpencodeError } from '../electron/opencode/client'
import { mapOpencodeError } from '../electron/opencode/bridge'
import {
  actionsForTools,
  autoRejectActions,
  buildPermissionRules,
} from '../electron/opencode/policy'
import type { OpencodeMessage } from '../electron/opencode/types'

describe('parseModelRef', () => {
  it('provider/model', () => {
    expect(parseModelRef('opencode/deepseek-v4.1-flash-free')).toEqual({
      providerID: 'opencode',
      id: 'deepseek-v4.1-flash-free',
    })
  })

  it('variants 用 # 后缀', () => {
    expect(parseModelRef('opencode/glm-4.6-free#high')).toEqual({
      providerID: 'opencode',
      id: 'glm-4.6-free',
      variant: 'high',
    })
  })

  it('缺 provider 时补默认值', () => {
    expect(parseModelRef('deepseek-v4.1-flash-free')).toEqual({
      providerID: DEFAULT_OPENCODE_PROVIDER,
      id: 'deepseek-v4.1-flash-free',
    })
  })

  it('非法输入抛错', () => {
    expect(() => parseModelRef('')).toThrow()
    expect(() => parseModelRef('   ')).toThrow()
    expect(() => parseModelRef('/abc')).toThrow()
    expect(() => parseModelRef('opencode/')).toThrow()
    expect(() => parseModelRef('#high')).toThrow()
  })

  it('formatModelRef / modelRefKey 往返一致', () => {
    const ref = { providerID: 'opencode', id: 'glm-4.6-free', variant: 'high' }
    expect(formatModelRef(ref)).toBe('opencode/glm-4.6-free#high')
    expect(modelRefKey(parseModelRef(formatModelRef(ref)))).toBe('opencode/glm-4.6-free#high')
    expect(modelRefKey({ providerID: ' opencode ', id: ' x ' })).toBe('opencode/x')
  })
})

describe('SseParser', () => {
  it('解析单帧并忽略心跳注释', () => {
    const parser = new SseParser()
    const frames = parser.push(': heartbeat\n\ndata: {"type":"a"}\n\n')
    expect(frames).toHaveLength(1)
    expect(JSON.parse(frames[0].data)).toEqual({ type: 'a' })
  })

  it('兼容 CRLF 与多行 data', () => {
    const parser = new SseParser()
    const frames = parser.push('data: line1\r\ndata: line2\r\n\r\n')
    expect(frames).toHaveLength(1)
    expect(frames[0].data).toBe('line1\nline2')
  })

  it('一个 chunk 内多帧 + 跨 chunk 断帧', () => {
    const parser = new SseParser()
    expect(parser.push('data: 1\n\ndata: 2\n\n')).toHaveLength(2)
    expect(parser.push('data: {"ty')).toHaveLength(0)
    const frames = parser.push('pe":"x"}\n\n')
    expect(frames).toHaveLength(1)
    expect(JSON.parse(frames[0].data)).toEqual({ type: 'x' })
  })

  it('data: 无空格也可解析；结束后 flush 未闭合帧', () => {
    const parser = new SseParser()
    const frames = parser.push('event: e\ndata:{"a":1}')
    expect(frames).toHaveLength(0)
    const flushed = parser.flush()
    expect(flushed).toHaveLength(1)
    expect(flushed[0].event).toBe('e')
    expect(JSON.parse(flushed[0].data)).toEqual({ a: 1 })
  })
})

describe('contentToText', () => {
  it('string / parts / 对象', () => {
    expect(contentToText('abc')).toBe('abc')
    expect(contentToText([{ type: 'text', text: 'a' }, { type: 'image_url' }, 'b'])).toBe('a\nb')
    expect(contentToText({ text: 'obj' })).toBe('obj')
    expect(contentToText(null)).toBe('')
    expect(contentToText(42)).toBe('42')
  })
})

describe('buildBridgePrompt', () => {
  it('system 合并到单独段落，对话带角色标记', () => {
    const prompt = buildBridgePrompt([
      { role: 'system', content: '你是编辑' },
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '回复' },
      { role: 'user', content: '第二轮' },
    ])
    expect(prompt).toContain('[system]\n你是编辑')
    expect(prompt).toContain('[conversation]\nuser: 第一轮\n\nassistant: 回复\n\nuser: 第二轮')
    expect(prompt).toContain('不要调用任何工具')
  })

  it('只保留最后 N 条并标记省略', () => {
    const messages = Array.from({ length: 25 }, (_, i) => ({ role: 'user', content: `m${i}` }))
    const prompt = buildBridgePrompt(messages, { maxMessages: 3 })
    expect(prompt).toContain('更早的对话已省略')
    expect(prompt).toContain('m24')
    expect(prompt).not.toContain('m20')
  })

  it('超长对话从头裁剪，保留尾部', () => {
    const head = 'A'.repeat(4000)
    const tail = 'B'.repeat(1000)
    const prompt = buildBridgePrompt(
      [
        { role: 'user', content: head },
        { role: 'user', content: tail },
      ],
      { maxChars: 1500 },
    )
    expect(prompt).toContain('B'.repeat(500))
    expect(prompt).not.toContain('A'.repeat(2000))
  })

  it('跳过空消息', () => {
    const prompt = buildBridgePrompt([
      { role: 'user', content: '   ' },
      { role: 'user', content: '有效' },
    ])
    expect(prompt).toContain('user: 有效')
    expect(prompt).not.toContain('user:    ')
  })
})

describe('extractAssistantText', () => {
  it('取最后一条 assistant 的 text 部分', () => {
    const messages: OpencodeMessage[] = [
      { id: 'm1', type: 'user', content: [{ type: 'text', text: '问题' }] },
      {
        id: 'm2',
        type: 'assistant',
        content: [
          { type: 'reasoning', text: '思考' },
          { type: 'text', text: '第一段' },
          { type: 'text', text: '第二段' },
        ],
      },
    ]
    expect(extractAssistantText(messages)).toBe('第一段第二段')
  })

  it('没有 text 部分时回退到 message.text；无 assistant 返回空串', () => {
    expect(
      extractAssistantText([{ id: 'm', type: 'assistant', content: [], text: '兜底' }]),
    ).toBe('兜底')
    expect(extractAssistantText([{ id: 'u', type: 'user', content: [{ type: 'text', text: 'x' }] }])).toBe('')
    expect(extractAssistantText([])).toBe('')
  })

  it('extractAssistantError 取最后一条带 error 的 assistant', () => {
    const messages: OpencodeMessage[] = [
      { id: 'a', type: 'assistant', error: { message: '旧错误' } },
      { id: 'b', type: 'user' },
      { id: 'c', type: 'assistant', error: { name: 'ProviderError' } },
    ]
    expect(extractAssistantError(messages)).toBe('ProviderError')
  })
})

describe('withTimeout', () => {
  it('按时完成则透传结果', async () => {
    await expect(withTimeout(Promise.resolve(7), 50)).resolves.toBe(7)
  })

  it('超时抛错；timeoutMs=0 表示不限', async () => {
    await expect(withTimeout(new Promise<number>(() => undefined), 5)).rejects.toThrow('超时')
    await expect(withTimeout(Promise.resolve(1), 0)).resolves.toBe(1)
  })
})

describe('mapOpencodeError', () => {  it('429 免费额度 → rate_limit_error + Retry-After', () => {
    const mapped = mapOpencodeError(
      new OpencodeError(429, 'FreeUsageLimitError', 'Free usage limit reached', 72_000_000),
    )
    expect(mapped).toMatchObject({ status: 429, type: 'rate_limit_error', code: 'free_usage_limit' })
    expect(mapped?.retryAfterSeconds).toBe(72_000)
  })

  it('未启动/网络错误 → 503 service_unavailable', () => {
    const mapped = mapOpencodeError(new OpencodeError(0, 'network', 'ECONNREFUSED'))
    expect(mapped).toMatchObject({ status: 503, type: 'service_unavailable' })
  })

  it('凭据缺失/失效 → 503 configuration_error', () => {
    expect(mapOpencodeError(new OpencodeError(0, 'config', 'missing'))).toMatchObject({
      status: 503,
      type: 'configuration_error',
    })
    expect(mapOpencodeError(new OpencodeError(401, 'http', 'unauthorized'))).toMatchObject({
      status: 503,
      type: 'configuration_error',
    })
  })

  it('其他上游错误 → 502', () => {
    expect(mapOpencodeError(new OpencodeError(500, 'Unknown', 'boom'))).toMatchObject({
      status: 502,
      type: 'upstream_error',
    })
    expect(mapOpencodeError(new Error('random'))).toMatchObject({ status: 502 })
  })
})

describe('policy: 权限清单映射', () => {
  it('DevWorkbench 工具名映射到 OpenCode action', () => {
    expect([...actionsForTools(['exec_command']) ]).toEqual(['shell'])
    expect([...actionsForTools(['write_file'])]).toEqual(['write', 'edit', 'patch'])
    expect([...actionsForTools(['shell', 'read'])]).toEqual(['shell', 'read'])
    expect([...actionsForTools(['未知工具'])]).toEqual(['未知工具'])
    expect([...actionsForTools([])]).toEqual([])
  })

  it('禁用 exec_command → deny shell（安全基线不被绕过）', () => {
    const rules = buildPermissionRules(['exec_command', 'run_hook'], [])
    expect(rules).toContainEqual({ action: 'shell', resource: '*', effect: 'deny' })
  })

  it('禁用 read_file 只能 ask（deny read 会触发免费额度 429）', () => {
    const rules = buildPermissionRules(['read_file'], [])
    const read = rules.filter((r) => r.action === 'read')
    expect(read).toEqual([{ action: 'read', resource: '*', effect: 'ask' }])
    expect(autoRejectActions(['read_file']).has('read')).toBe(true)
  })

  it('审批清单对应的动作改成 ask；deny 优先且不重复', () => {
    const rules = buildPermissionRules(['exec_command'], ['write_file', 'read_file'])
    const byAction = new Map(rules.map((r) => [r.action, r.effect]))
    expect(byAction.get('shell')).toBe('deny')
    expect(byAction.get('write')).toBe('ask')
    expect(byAction.get('edit')).toBe('ask')
    expect(byAction.get('read')).toBe('ask')
    // 危险动作默认进入审批墙
    expect(byAction.get('patch')).toBe('ask')
    expect(byAction.get('task')).toBe('ask')
    // 没有重复项
    expect(new Set(rules.map((r) => `${r.action}:${r.effect}`)).size).toBe(rules.length)
    // 绝不出现 allow（只收紧、不放宽）
    expect(rules.some((r) => r.effect === 'allow')).toBe(false)
  })
})
