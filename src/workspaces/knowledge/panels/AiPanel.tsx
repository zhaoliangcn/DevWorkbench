import { useState, useRef } from 'react'
import { useStore } from '../../../store/knowledgeStore'
import { useAssistantStore } from '../../../store/assistantStore'
import { callAi, fromAssistantModel } from '../utils/ai'
import { electronAPI } from '../../toolbox/utils/electron'
import type { AiAction } from '../../../types'
import {
  Play,
  Square,
  Copy,
  Check,
  Loader2,
  Settings2,
  ChevronDown,
  Wand2,
  FileText,
  ListChecks,
  FileOutput,
  AlignLeft,
} from 'lucide-react'

const ACTIONS: { id: AiAction; label: string; icon: React.ReactNode; desc: string }[] = [
  { id: 'continue', label: '续写', icon: <Play size={14} />, desc: '从末尾自然续写内容' },
  { id: 'expand', label: '扩写', icon: <Wand2 size={14} />, desc: '丰富细节和论证' },
  { id: 'grammar', label: '语法检查', icon: <ListChecks size={14} />, desc: '修正语法和错别字' },
  { id: 'summarize', label: '摘要', icon: <FileOutput size={14} />, desc: '提取核心要点' },
  { id: 'format', label: '格式优化', icon: <AlignLeft size={14} />, desc: '规范排版和格式' },
]

export default function AiPanel() {
  const activeNoteId = useStore((s) => s.activeNoteId)
  const notes = useStore((s) => s.notes)
  const updateNoteContent = useStore((s) => s.updateNoteContent)

  // 复用「设置 → AI 助手」的模型配置：跟随 activeModel，可在面板内切换
  const models = useAssistantStore((s) => s.models)
  const activeModel = useAssistantStore((s) => s.activeModel)
  const setActiveModel = useAssistantStore((s) => s.setActiveModel)

  // activeModel 可能指向已删除的模型，此时回退到列表第一个
  const current = models.find((m) => m.name === activeModel) ?? models[0]
  const aiConfig = current ? fromAssistantModel(current) : null

  const [result, setResult] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [showSettings, setShowSettings] = useState(false)
  const [copied, setCopied] = useState(false)
  const [applied, setApplied] = useState(false)
  const abortRef = useRef<AbortController | null>(null)

  const activeNote = activeNoteId ? notes[activeNoteId] : null

  const handleAction = async (action: AiAction) => {
    if (!activeNote || !aiConfig) return
    setLoading(true)
    setError('')
    setResult('')
    setApplied(false)

    abortRef.current = new AbortController()

    try {
      const content = activeNote.content
      const response = await callAi(aiConfig, action, content)
      setResult(response)
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError('已取消')
      } else {
        setError(err instanceof Error ? err.message : '请求失败')
      }
    } finally {
      setLoading(false)
      abortRef.current = null
    }
  }

  const handleStop = () => {
    abortRef.current?.abort()
  }

  const handleApply = (mode: 'replace' | 'append') => {
    if (!activeNoteId || !result) return

    if (mode === 'replace') {
      updateNoteContent(activeNoteId, result)
    } else {
      updateNoteContent(activeNoteId, activeNote!.content + '\n\n' + result)
    }
    setApplied(true)
    setTimeout(() => setApplied(false), 2000)
  }

  // 走主进程 clipboard（渲染层 navigator.clipboard 在部分加载环境会被静默拒绝）
  const handleCopy = async () => {
    const ok = await electronAPI.copyText(result)
    if (!ok) {
      alert('复制失败，请手动复制')
      return
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  if (!activeNote) {
    return (
      <div className="panel-empty">
        <p>请先选择一个笔记</p>
      </div>
    )
  }

  if (!aiConfig) {
    return (
      <div className="panel-empty">
        <p>请先在「设置 → AI 助手」中添加模型配置</p>
      </div>
    )
  }

  return (
    <div className="ai-panel">
      <div className="ai-actions">
        {ACTIONS.map((act) => (
          <button
            key={act.id}
            className="ai-action-btn"
            onClick={() => handleAction(act.id)}
            disabled={loading}
            title={act.desc}
          >
            {loading ? <Loader2 size={14} className="spin" /> : act.icon}
            <span>{act.label}</span>
          </button>
        ))}
      </div>

      {loading && (
        <button className="ai-stop-btn" onClick={handleStop}>
          <Square size={12} /> 停止生成
        </button>
      )}

      {error && <div className="ai-error">{error}</div>}

      {result && (
        <div className="ai-result">
          <div className="ai-result-header">
            <span className="ai-result-title">生成结果</span>
            <div className="ai-result-actions">
              <button className="icon-btn-small" onClick={handleCopy} title="复制">
                {copied ? <Check size={12} /> : <Copy size={12} />}
              </button>
              <button
                className="ai-apply-btn"
                onClick={() => handleApply('replace')}
              >
                {applied ? <Check size={12} /> : <FileText size={12} />}
                {applied ? '已应用' : '替换原文'}
              </button>
              <button
                className="ai-apply-btn"
                onClick={() => handleApply('append')}
              >
                <Play size={12} /> 追加到末尾
              </button>
            </div>
          </div>
          <div className="ai-result-content markdown-body">
            {result}
          </div>
        </div>
      )}

      <div className="ai-settings">
        <button
          className="ai-settings-toggle"
          onClick={() => setShowSettings(!showSettings)}
        >
          <Settings2 size={14} />
          <span>模型设置</span>
          <ChevronDown
            size={14}
            style={{ transform: showSettings ? 'rotate(180deg)' : '' }}
          />
        </button>

        {showSettings && (
          <div className="ai-settings-body">
            <div className="ai-setting-group">
              <label>模型（与 AI 助手共用配置）</label>
              <select
                className="ai-model-select"
                value={current.name}
                onChange={(e) => setActiveModel(e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name} · {m.model}
                  </option>
                ))}
              </select>
              <p className="ai-model-hint">
                模型列表在「设置 → AI 助手」中维护，此处切换即切换助手的活跃模型。
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
