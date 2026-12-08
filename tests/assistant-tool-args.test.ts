// 工具参数 JSON 修复测试：模型在字符串值里输出未转义引号/裸控制字符时的兜底
import { describe, it, expect } from 'vitest'
import { repairToolArgsJson } from '../electron/ipc/assistant-tool-args'

describe('repairToolArgsJson', () => {
  it('合法 JSON 原样返回', () => {
    const ok = '{"message":"正常文本","n":1}'
    expect(repairToolArgsJson(ok)).toBe(ok)
  })

  it('修复字符串值内未转义的引号（finish 长文实际形态）', () => {
    const bad = '{"message":"巷口的墙上，用红漆画着一个大大的"拆"字，旁边写着"2026年12月"。"}'
    const fixed = repairToolArgsJson(bad)
    const parsed = JSON.parse(fixed) as { message: string }
    expect(parsed.message).toBe('巷口的墙上，用红漆画着一个大大的"拆"字，旁边写着"2026年12月"。')
  })

  it('修复嵌套对象与数组字符串中的未转义引号', () => {
    const bad = '{"a":{"b":"x "y" z"},"list":["p "q" r"]}'
    const fixed = repairToolArgsJson(bad)
    expect(JSON.parse(fixed)).toEqual({ a: { b: 'x "y" z' }, list: ['p "q" r'] })
  })

  it('转义字符串内裸换行与制表符', () => {
    const bad = '{"message":"第一行\n第二行\t结束"}'
    const fixed = repairToolArgsJson(bad)
    expect(JSON.parse(fixed)).toEqual({ message: '第一行\n第二行\t结束' })
  })

  it('已转义引号与反斜杠不被二次转义', () => {
    const ok = '{"message":"他说：\\"好\\"\\n路径 C:\\\\tmp"}'
    expect(repairToolArgsJson(ok)).toBe(ok)
    expect(JSON.parse(repairToolArgsJson(ok))).toEqual({ message: '他说："好"\n路径 C:\\tmp' })
  })

  it('截断 JSON 原样返回，交由上游截断修复链', () => {
    const bad = '{"message":"写了一半'
    expect(repairToolArgsJson(bad)).toBe(bad)
  })

  it('空参数原样返回', () => {
    expect(repairToolArgsJson('')).toBe('')
    expect(repairToolArgsJson('   ')).toBe('   ')
  })
})
