import { useState, useEffect } from 'react'
import { useAppStore } from '../../store/appStore'
import { useAssistantStore, DEFAULT_ASSISTANT_POLICY } from '../../store/assistantStore'
import { useExplorerStore } from '../../store/explorerStore'
import { electronAPI } from '../toolbox/utils/electron'
import { assistantAPI } from '../assistant/utils/electron'
import { Plus, Trash2, Power, PowerOff } from 'lucide-react'
import '../assistant/assistant.css'

// 统一设置页：来自 dev-tool-box SettingsModule，状态以 appStore 为单一数据源
export function SettingsWorkspace() {
  const theme = useAppStore((s) => s.theme)
  const setTheme = useAppStore((s) => s.setTheme)
  const fontSize = useAppStore((s) => s.fontSize)
  const setFontSize = useAppStore((s) => s.setFontSize)
  const cursorBlink = useAppStore((s) => s.cursorBlink)
  const setCursorBlink = useAppStore((s) => s.setCursorBlink)
  const [version, setVersion] = useState('')

  // AI 助手：模型配置（assistantStore 为单一数据源，保存时经 IPC 热替换）
  const models = useAssistantStore((s) => s.models)
  const activeModel = useAssistantStore((s) => s.activeModel)
  const addModel = useAssistantStore((s) => s.addModel)
  const updateModel = useAssistantStore((s) => s.updateModel)
  const removeModel = useAssistantStore((s) => s.removeModel)
  const assistantStatus = useAssistantStore((s) => s.status)
  const assistantError = useAssistantStore((s) => s.error)
  const workingDir = useAssistantStore((s) => s.workingDir)
  const setWorkingDir = useAssistantStore((s) => s.setWorkingDir)
  const [saving, setSaving] = useState(false)

  // 三段式权限清单（切片 E）：本地文本编辑态，保存时解析为清单
  const [needsApprovalText, setNeedsApprovalText] = useState(
    useAssistantStore.getState().policy.needsApproval.join(', '),
  )
  const [disabledText, setDisabledText] = useState(
    useAssistantStore.getState().policy.disabled.join(', '),
  )
  const [policySaved, setPolicySaved] = useState(false)

  /** 逗号 / 中文逗号 / 空白分隔 → 去重清单 */
  const parseList = (text: string) =>
    [...new Set(text.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean))]

  const currentPolicy = () => ({
    needsApproval: parseList(needsApprovalText),
    disabled: parseList(disabledText),
  })

  const handleSavePolicy = () => {
    useAssistantStore.getState().setPolicy(currentPolicy())
    setPolicySaved(true)
    setTimeout(() => setPolicySaved(false), 2000)
  }

  const handleResetPolicy = () => {
    setNeedsApprovalText(DEFAULT_ASSISTANT_POLICY.needsApproval.join(', '))
    setDisabledText(DEFAULT_ASSISTANT_POLICY.disabled.join(', '))
    useAssistantStore.getState().setPolicy(DEFAULT_ASSISTANT_POLICY)
  }

  const applyAssistantConfig = async (modelsToSave?: AssistantModelConfig[]) => {
    const finalModels = modelsToSave ?? models
    const active = finalModels.find((m) => m.name === activeModel) ?? finalModels[0]
    if (!active) return
    setSaving(true)
    try {
      const policy = currentPolicy()
      useAssistantStore.getState().setPolicy(policy)
      const res = await assistantAPI.start({
        models: finalModels,
        activeModel: active.name,
        schedulerEnabled: true,
        approvalEnabled: useAssistantStore.getState().approvalEnabled,
        policy,
        workingDir: useAssistantStore.getState().workingDir || undefined,
      })
      useAssistantStore.getState().setStatus(res.status)
      useAssistantStore.getState().setError(res.error ?? '')
      if (!res.success) useAssistantStore.getState().setError(res.error ?? '启动失败')
    } catch (e) {
      useAssistantStore.getState().setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleSaveModel = () => {
    void applyAssistantConfig()
  }

  const handleAddModel = () => {
    const name = `model-${models.length + 1}`
    addModel({
      name,
      provider: 'openai',
      apiUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
      temperature: 0.7,
      maxOutputTokens: 2048,
    })
  }

  const handleStopAssistant = async () => {
    await assistantAPI.stop()
    useAssistantStore.getState().setStatus(null)
  }

  /** 选择助手工作目录（系统对话框）；改动经「保存并重启助手」生效；
   *  反向同步助手页左侧文件面板根目录（setRoot 内 workingDir 已同值，幂等不重启） */
  const handlePickWorkingDir = async () => {
    const res = await assistantAPI.pickWorkingDir()
    if (res.success && !res.canceled && res.path) {
      setWorkingDir(res.path)
      const ex = useExplorerStore.getState()
      if (ex.root !== res.path) {
        const name = res.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || res.path
        ex.setRoot(res.path, name)
      }
    }
  }

  const handleResetWorkingDir = () => setWorkingDir('')

  // OpenCode 免费模型：本地服务发现 + 模型清单（失败不阻塞其他设置）
  const [ocModels, setOcModels] = useState<OpencodeModelInfo[]>([])
  const [ocInfo, setOcInfo] = useState<{ available: boolean; bridgeUrl: string | null; error?: string } | null>(null)
  const [ocLoading, setOcLoading] = useState(false)

  const loadOpencode = async (refresh = false) => {
    setOcLoading(true)
    try {
      if (refresh) await electronAPI.opencodeRefresh()
      const [status, list] = await Promise.all([electronAPI.opencodeStatus(), electronAPI.opencodeModels()])
      setOcInfo({
        available: status.available && list.success,
        bridgeUrl: status.bridgeUrl,
        error: status.error ?? list.error,
      })
      if (list.success) setOcModels(list.models)
    } catch (e) {
      setOcInfo({ available: false, bridgeUrl: null, error: e instanceof Error ? e.message : String(e) })
    } finally {
      setOcLoading(false)
    }
  }

  // 挂载时拉取 OpenCode 本地服务状态（外部系统，异步回调内 setState），规则在此为误报
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    void loadOpencode()
  }, [])
  /* eslint-enable react-hooks/set-state-in-effect */

  useEffect(() => {
    ;(async () => {
      try {
        setVersion(await electronAPI.getAppVersion())
      } catch {
        setVersion('1.0.0')
      }
    })()
  }, [])

  return (
    <div className="settings-page">
      <div className="settings-container">
        <h2>设置</h2>

        <div className="settings-section">
          <h4>外观</h4>
          <div className="setting-row">
            <label>主题</label>
            <select value={theme} onChange={(e) => setTheme(e.target.value as 'light' | 'dark')}>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </div>
          <div className="setting-row">
            <label>字体大小</label>
            <input
              type="number"
              value={fontSize}
              onChange={(e) => setFontSize(parseInt(e.target.value) || 16)}
              min="12"
              max="24"
            />
          </div>
        </div>

        <div className="settings-section">
          <h4>终端</h4>
          <div className="setting-row">
            <label>光标闪烁（SSH 终端）</label>
            <input
              type="checkbox"
              checked={cursorBlink}
              onChange={(e) => setCursorBlink(e.target.checked)}
            />
          </div>
        </div>

        <div className="settings-section">
          <h4>AI 助手</h4>
          <p className="settings-hint">
            模型配置用于顶栏「AI 助手」工作区（嵌入 dev-assistant-ts）。工作目录是助手读写文件、
            存储会话与定时任务的根目录，修改后经「保存并重启助手」生效。
          </p>

          <div className="setting-row assistant-workdir-row">
            <label>工作目录</label>
            <div className="assistant-workdir">
              <span className="assistant-workdir-path" title={workingDir || '跟随知识库 Vault'}>
                {workingDir || '跟随知识库 Vault'}
              </span>
              <button className="assistant-btn" onClick={() => void handlePickWorkingDir()}>
                选择…
              </button>
              {workingDir && (
                <button className="assistant-btn" onClick={handleResetWorkingDir}>
                  恢复默认
                </button>
              )}
            </div>
          </div>

          {models.map((m, idx) => (
            // key 用 index：name 可编辑，作 key 会在改名时重建组件丢失焦点
            <div key={idx} className="assistant-model-card">
              <div className="assistant-model-head">
                <input
                  className="assistant-model-name"
                  value={m.name}
                  onChange={(e) => updateModel(m.name, { name: e.target.value })}
                  placeholder="名称"
                />
                <button
                  className="assistant-active-toggle"
                  onClick={() => {
                    useAssistantStore.getState().setActiveModel(m.name)
                    // 运行中热切换活跃 provider（修 3）：否则仅更新 store，重启前不生效
                    if (useAssistantStore.getState().status?.running) {
                      void assistantAPI.switchModel(m.name)
                    }
                  }}
                  title="设为活跃模型"
                >
                  {activeModel === m.name ? '✓ 活跃' : '设为活跃'}
                </button>
                <button className="icon-btn-small" onClick={() => removeModel(m.name)} title="删除">
                  <Trash2 size={13} />
                </button>
              </div>
              <div className="assistant-model-grid">
                <label>
                  Provider
                  <select
                    value={m.provider}
                    onChange={(e) => {
                      const provider = e.target.value as AssistantModelConfig['provider']
                      if (provider === 'opencode') {
                        const firstFree = ocModels.find((o) => o.free) ?? ocModels[0]
                        updateModel(m.name, {
                          provider,
                          apiKey: '',
                          model: firstFree ? firstFree.id : m.model,
                        })
                        return
                      }
                      updateModel(m.name, {
                        provider,
                        apiUrl:
                          provider === 'ollama'
                            ? 'http://localhost:11434/v1'
                            : provider === 'openai'
                              ? 'https://api.openai.com/v1'
                              : m.apiUrl,
                      })
                    }}
                  >
                    <option value="ollama">ollama</option>
                    <option value="openai">openai</option>
                    <option value="openai-compatible">openai-compatible</option>
                    <option value="opencode">opencode（本地免费模型）</option>
                  </select>
                </label>
                {m.provider === 'opencode' ? (
                  <label>
                    模型
                    <span className="assistant-model-picker">
                      <select
                        value={m.model}
                        onChange={(e) => updateModel(m.name, { model: e.target.value })}
                      >
                        {m.model && !ocModels.some((o) => o.id === m.model) && (
                          <option value={m.model}>{m.model}（当前）</option>
                        )}
                        {ocModels.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.free ? '★ ' : ''}
                            {o.name} · {o.id}
                          </option>
                        ))}
                      </select>
                      <button
                        className="assistant-btn"
                        onClick={() => void loadOpencode(true)}
                        disabled={ocLoading}
                      >
                        {ocLoading ? '读取中…' : '刷新'}
                      </button>
                    </span>
                  </label>
                ) : (
                  <label>
                    模型
                    <input
                      value={m.model}
                      onChange={(e) => updateModel(m.name, { model: e.target.value })}
                      placeholder="qwen2.5:7b / gpt-4o-mini"
                    />
                  </label>
                )}
                {m.provider === 'opencode' && (
                  <div className="assistant-model-grid-wide assistant-model-note">
                    {ocInfo?.available
                      ? `已连接 OpenCode 本地服务（${ocModels.length} 个模型）。工具走 OpenCode 自带的 shell/read/edit 等，审批墙照常生效。`
                      : `未连接 OpenCode 服务：${ocInfo?.error ?? '请先启动并登录 OpenCode 桌面端'}`}
                    {ocInfo?.bridgeUrl && (
                      <>
                        <br />
                        知识库 AI 桥接端点：<code>{ocInfo.bridgeUrl}</code>（模型名如
                        <code>opencode/deepseek-v4.1-flash-free</code>，API Key 见 userData/api-config.json）
                      </>
                    )}
                    <br />
                    免费额度为账号级、临时；建议优先使用
                    <code> deepseek-v4.1-flash-free </code>/
                    <code> glm-5.3-flash-free </code>（零保留）。部分免费模型可能收集数据或地区受限，勿提交机密内容。
                  </div>
                )}
                {m.provider !== 'opencode' && (
                  <label className="assistant-model-grid-wide">
                    API 端点
                    <input
                      value={m.apiUrl}
                      onChange={(e) => updateModel(m.name, { apiUrl: e.target.value })}
                      placeholder="http://localhost:11434/v1"
                    />
                  </label>
                )}
                {m.provider !== 'ollama' && m.provider !== 'opencode' && (
                  <label className="assistant-model-grid-wide">
                    API Key
                    <input
                      type="password"
                      value={m.apiKey}
                      onChange={(e) => updateModel(m.name, { apiKey: e.target.value })}
                      placeholder="sk-..."
                    />
                  </label>
                )}
                {m.provider !== 'opencode' && (
                  <label>
                    温度 ({m.temperature})
                    <input
                      type="range"
                      min="0"
                      max="2"
                      step="0.1"
                      value={m.temperature}
                      onChange={(e) => updateModel(m.name, { temperature: parseFloat(e.target.value) })}
                    />
                  </label>
                )}
                {m.provider !== 'opencode' && (
                  <label>
                    最大 Token
                    <input
                      type="number"
                      value={m.maxOutputTokens}
                      min="256"
                      max="32768"
                      onChange={(e) => updateModel(m.name, { maxOutputTokens: parseInt(e.target.value) || 2048 })}
                    />
                  </label>
                )}
              </div>
            </div>
          ))}

          <div className="assistant-model-actions">
            <button className="assistant-btn" onClick={handleAddModel}>
              <Plus size={13} /> 添加模型
            </button>
            <button className="assistant-btn primary" onClick={handleSaveModel} disabled={saving || models.length === 0}>
              {saving ? '保存中…' : '保存并重启助手'}
            </button>
            <button
              className="assistant-btn"
              onClick={handleStopAssistant}
              disabled={!assistantStatus?.running}
            >
              {assistantStatus?.running ? <PowerOff size={13} /> : <Power size={13} />} 停止助手
            </button>
          </div>

          <div className="assistant-policy-card">
            <h5>工具权限（三段式清单）</h5>
            <p className="settings-hint">
              强制审批：名单内工具每次执行前弹出审批确认；禁用：启动时不注册（LLM 不可见，含任意命令执行面）；
              其余低危工具自动放行。以逗号分隔，「保存并重启助手」后生效。
            </p>
            <label>
              强制审批（needs-approval）
              <input
                value={needsApprovalText}
                onChange={(e) => setNeedsApprovalText(e.target.value)}
                placeholder="write_file, edit_file"
                spellCheck={false}
              />
            </label>
            <label>
              禁用（disabled）
              <input
                value={disabledText}
                onChange={(e) => setDisabledText(e.target.value)}
                placeholder="exec_command, run_hook"
                spellCheck={false}
              />
            </label>
            <div className="assistant-model-actions">
              <button className="assistant-btn primary" onClick={handleSavePolicy}>
                {policySaved ? '已保存' : '保存权限清单'}
              </button>
              <button className="assistant-btn" onClick={handleResetPolicy}>
                恢复默认
              </button>
            </div>
          </div>

          {assistantStatus?.running && (
            <p className="settings-hint">
              运行中 · 会话 {assistantStatus.sessionId ?? '-'} · 活跃模型{' '}
              {assistantStatus.activeProvider ?? '-'} · {assistantStatus.url ?? '(仅 IPC 模式)'}
            </p>
          )}
          {assistantError && <p className="assistant-error">{assistantError}</p>}
        </div>

        <div className="settings-section">
          <h4>关于</h4>
          <div className="about-info">
            <p><strong>DevWorkbench 开发者工作台</strong></p>
            <p>版本: {version || '1.0.0'}</p>
            <p>一站式开发者工作台：知识库 + 开发工具箱</p>
          </div>
        </div>

        <span className="badge">AI 服务 / API Server 设置将在后续版本加入</span>
      </div>
    </div>
  )
}
