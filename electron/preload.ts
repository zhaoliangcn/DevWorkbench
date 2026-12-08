import { contextBridge, ipcRenderer, webUtils } from 'electron'

// Phase 1：各命名空间的 API 桩。
// 实际 handler 在 Phase 2（知识库）与 Phase 3（工具箱）中于主进程实现。
// 这里按设计文档 6.3 的分组暴露，保证渲染进程接口稳定。

const api = {
  app: {
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    getPlatform: () => ipcRenderer.invoke('app:getPlatform'),
  },
  vault: {
    getPath: () => ipcRenderer.invoke('vault:getPath'),
    getName: () => ipcRenderer.invoke('vault:getName'),
    select: () => ipcRenderer.invoke('vault:select'),
    /** vault 监听（附录 E E.3.6）：外部文件变更推送；返回取消订阅函数 */
    onChanged: (callback: (change: { relPath: string; kind: 'add' | 'change' | 'unlink' }) => void) => {
      const listener = (_event: unknown, change: { relPath: string; kind: 'add' | 'change' | 'unlink' }) =>
        callback(change)
      ipcRenderer.on('vault:changed', listener)
      return () => ipcRenderer.removeListener('vault:changed', listener)
    },
  },
  trash: {
    list: () => ipcRenderer.invoke('trash:list') as Promise<{ relPath: string; name: string; mtime: number }[]>,
    restore: (relPath: string) => ipcRenderer.invoke('trash:restore', relPath) as Promise<{ path: string }>,
    purge: (relPath: string) => ipcRenderer.invoke('trash:purge', relPath),
  },
  file: {
    read: (relativePath: string) => ipcRenderer.invoke('file:read', relativePath),
    write: (relativePath: string, content: string) => ipcRenderer.invoke('file:write', relativePath, content),
    writeBinary: (relativePath: string, base64: string) => ipcRenderer.invoke('file:writeBinary', relativePath, base64),
    readBinary: (relativePath: string) => ipcRenderer.invoke('file:readBinary', relativePath),
    delete: (relativePath: string) => ipcRenderer.invoke('file:delete', relativePath),
    list: () => ipcRenderer.invoke('file:list'),
    export: (relativePath: string, content: string) => ipcRenderer.invoke('file:export', relativePath, content),
    saveTextAs: (fileName: string, content: string, filterName?: string, extension?: string) =>
      ipcRenderer.invoke('file:saveTextAs', fileName, content, filterName, extension),
    copyText: (text: string) =>
      ipcRenderer.invoke('file:copyText', text) as Promise<{ success: boolean; error?: string }>,
    openTextFile: (filterName?: string, extensions?: string[]) =>
      ipcRenderer.invoke('file:openTextFile', filterName, extensions),
  },
  dir: {
    list: () => ipcRenderer.invoke('dir:list'),
    create: (relativePath: string) => ipcRenderer.invoke('dir:create', relativePath),
    delete: (relativePath: string) => ipcRenderer.invoke('dir:delete', relativePath),
  },
  ssh: {
    connect: (connectionId: string, config: Record<string, unknown>) => ipcRenderer.invoke('ssh:connect', connectionId, config),
    disconnect: (connectionId: string) => ipcRenderer.invoke('ssh:disconnect', connectionId),
    exec: (connectionId: string, command: string) => ipcRenderer.invoke('ssh:exec', connectionId, command),
    openShell: (connectionId: string, cols: number, rows: number) => ipcRenderer.invoke('ssh:openShell', connectionId, cols, rows),
    shellWrite: (connectionId: string, data: string) => ipcRenderer.invoke('ssh:shellWrite', connectionId, data),
    shellResize: (connectionId: string, cols: number, rows: number) => ipcRenderer.invoke('ssh:shellResize', connectionId, cols, rows),
    onShellData: (connectionId: string, callback: (data: string) => void) => {
      ipcRenderer.on('ssh:shellData', (_event, id: string, data: string) => {
        if (id === connectionId) callback(data)
      })
    },
    onShellError: (connectionId: string, callback: (error: string) => void) => {
      ipcRenderer.on('ssh:shellError', (_event, id: string, error: string) => {
        if (id === connectionId) callback(error)
      })
    },
    onShellClose: (connectionId: string, callback: () => void) => {
      ipcRenderer.on('ssh:shellClose', (_event, id: string) => {
        if (id === connectionId) callback()
      })
    },
  },
  system: {
    checkEnv: (envType: string) => ipcRenderer.invoke('system:checkEnv', envType),
    checkPort: (port: number, host?: string) => ipcRenderer.invoke('system:checkPort', port, host),
    getLocalIps: () => ipcRenderer.invoke('system:getLocalIps'),
    killProcess: (pid: number) => ipcRenderer.invoke('system:killProcess', pid),
    checkMirror: (url: string) => ipcRenderer.invoke('system:checkMirror', url),
    listProcesses: () => ipcRenderer.invoke('system:listProcesses'),
  },
  docker: {
    /** 附录 B.6.1：Docker 管理面板（docker CLI 封装，通道薄返回原始输出） */
    check: () => ipcRenderer.invoke('docker:check'),
    containers: () => ipcRenderer.invoke('docker:containers'),
    images: () => ipcRenderer.invoke('docker:images'),
    logs: (id: string, tail?: number) => ipcRenderer.invoke('docker:logs', id, tail),
    action: (action: string, id: string) => ipcRenderer.invoke('docker:action', action, id),
  },
  envfile: {
    /** 附录 B.6.3：.env 管理器（多选对话框 + 任意路径文本读取） */
    pick: () => ipcRenderer.invoke('envfile:pick'),
    read: (filePath: string) => ipcRenderer.invoke('envfile:read', filePath),
  },
  smb: {
    /** SMB 共享管理（smb:*，Windows net share / Linux smb.conf / macOS sharing） */
    check: () => ipcRenderer.invoke('smb:check'),
    list: () => ipcRenderer.invoke('smb:list'),
    create: (args: { name: string; path: string; remark?: string; readonly?: boolean; users?: string }) =>
      ipcRenderer.invoke('smb:create', args),
    delete: (name: string) => ipcRenderer.invoke('smb:delete', name),
    pickDir: () => ipcRenderer.invoke('smb:pickDir'),
  },
  secvault: {
    /** 附录 B.7：凭据保险库（主进程级 AES-256-GCM 加密存储） */
    status: () => ipcRenderer.invoke('secvault:status'),
    init: (password: string) => ipcRenderer.invoke('secvault:init', password),
    verify: (password: string) => ipcRenderer.invoke('secvault:verify', password),
    list: (password: string) => ipcRenderer.invoke('secvault:list', password),
    get: (password: string, id: string) => ipcRenderer.invoke('secvault:get', password, id),
    put: (
      password: string,
      payload: { id?: string; name: string; kind: string; value: string }
    ) => ipcRenderer.invoke('secvault:put', password, payload),
    del: (password: string, id: string) => ipcRenderer.invoke('secvault:delete', password, id),
  },
  http: {
    /** 附录 F F.2：HTTP 请求经主进程发出（绕 CORS），二进制响应 base64 回传 */
    request: (args: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) =>
      ipcRenderer.invoke('http:request', args),
  },
  webhook: {
    /** 附录 F F.3：Webhook 接收器 */
    list: () => ipcRenderer.invoke('webhook:list'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('webhook:setEnabled', enabled),
    clear: () => ipcRenderer.invoke('webhook:clear'),
    onReceived: (callback: (ev: unknown) => void) => {
      const listener = (_event: unknown, ev: unknown) => callback(ev)
      ipcRenderer.on('webhook:received', listener)
      return () => ipcRenderer.removeListener('webhook:received', listener)
    },
  },
  cron: {
    /** 附录 F F.4b：Cron 触发调度器（HTTP/脚本目标；Agent 目标 F.4c 接入） */
    getTasks: () => ipcRenderer.invoke('cron:tasks:get'),
    setTasks: (tasks: unknown[]) => ipcRenderer.invoke('cron:tasks:set', tasks),
    trigger: (taskId: string) => ipcRenderer.invoke('cron:trigger', taskId),
    clearLogs: () => ipcRenderer.invoke('cron:logs:clear'),
    onLog: (callback: (entry: unknown) => void) => {
      const listener = (_event: unknown, entry: unknown) => callback(entry)
      ipcRenderer.on('cron:log', listener)
      return () => ipcRenderer.removeListener('cron:log', listener)
    },
  },
  redis: {
    /** 附录 F F.5：Redis 客户端（ioredis 常驻主进程） */
    connect: (args: { id: string; host: string; port: number; password?: string; db?: number }) =>
      ipcRenderer.invoke('redis:connect', args),
    exec: (id: string, command: string) => ipcRenderer.invoke('redis:exec', id, command),
    scan: (id: string, cursor: string, match: string, count: number) =>
      ipcRenderer.invoke('redis:scan', id, cursor, match, count),
    disconnect: (id: string) => ipcRenderer.invoke('redis:disconnect', id),
  },
  sqlite: {
    /** 附录 F F.6：SQLite 浏览器（better-sqlite3 主进程单例） */
    check: () => ipcRenderer.invoke('sqlite:check'),
    open: () => ipcRenderer.invoke('sqlite:open'),
    tables: () => ipcRenderer.invoke('sqlite:tables'),
    columns: (table: string) => ipcRenderer.invoke('sqlite:columns', table),
    rows: (table: string, where: string, page: number) => ipcRenderer.invoke('sqlite:rows', table, where, page),
    exec: (sql: string) => ipcRenderer.invoke('sqlite:exec', sql),
    close: () => ipcRenderer.invoke('sqlite:close'),
  },
  iconconvert: {
    /** 工具箱：图标格式转换（iconconvert:*，主进程 nativeImage + 纯 JS ICO/ICNS 容器） */
    open: () => ipcRenderer.invoke('iconconvert:open'),
    generate: (args: { path: string; target: 'ico' | 'icns' | 'png'; sizes?: number[] }) =>
      ipcRenderer.invoke('iconconvert:generate', args),
    save: (args: { items: { name: string; base64: string }[]; defaultDir?: string }) =>
      ipcRenderer.invoke('iconconvert:save', args),
  },
  pdf: {
    /** 工具箱：PDF 工具（pdf:*，主进程 IO 壳；合并/拆分引擎在渲染层 pure/pdf.ts） */
    pickFiles: () => ipcRenderer.invoke('pdf:pickFiles'),
    pickPdf: () => ipcRenderer.invoke('pdf:pickPdf'),
    pickImages: () => ipcRenderer.invoke('pdf:pickImages'),
    readBytes: (args: { path: string }) => ipcRenderer.invoke('pdf:readBytes', args),
    savePdf: (args: { base64: string; suggestedName: string }) => ipcRenderer.invoke('pdf:savePdf', args),
    saveFiles: (args: { items: { name: string; base64: string }[] }) =>
      ipcRenderer.invoke('pdf:saveFiles', args),
    imagesToPdf: (args: { paths: string[]; pageSize: 'auto' | 'a4' }) =>
      ipcRenderer.invoke('pdf:imagesToPdf', args),
  },
  backup: {
    /** 工具箱：文件夹备份（backup:*，主进程异步遍历 + 逐文件复制，进度推送与取消） */
    pickSource: () => ipcRenderer.invoke('backup:pickSource'),
    pickTarget: () => ipcRenderer.invoke('backup:pickTarget'),
    estimate: (args: { sourcePath: string; excludes?: unknown }) => ipcRenderer.invoke('backup:estimate', args),
    run: (args: { sourcePath: string; targetDir: string; backupName: string; excludes?: unknown; overwrite?: boolean; zip?: boolean }) =>
      ipcRenderer.invoke('backup:run', args),
    cancel: () => ipcRenderer.invoke('backup:cancel'),
    onProgress: (callback: (p: unknown) => void) => {
      const listener = (_event: unknown, p: unknown) => callback(p)
      ipcRenderer.on('backup:progress', listener)
      return () => ipcRenderer.removeListener('backup:progress', listener)
    },
  },
  archive: {
    /** 工具箱：文件解压（archive:*，主进程 IO 壳；列表/净化/解压引擎在渲染层 pure/archive.ts） */
    pick: () => ipcRenderer.invoke('archive:pick'),
    pickTarget: () => ipcRenderer.invoke('archive:pickTarget'),
    readBytes: () => ipcRenderer.invoke('archive:readBytes'),
    writeStart: (args: { conflict: 'overwrite' | 'skip' | 'rename' }) =>
      ipcRenderer.invoke('archive:writeStart', args),
    writeBatch: (args: {
      opId: string
      items: { path: string; kind: 'file' | 'dir'; base64?: string }[]
    }) => ipcRenderer.invoke('archive:writeBatch', args),
    finish: (args: { opId: string; abort?: boolean }) => ipcRenderer.invoke('archive:finish', args),
    cancel: () => ipcRenderer.invoke('archive:cancel'),
  },
  alarm: {
    /** 工具箱：闹钟提醒（alarm:*，主进程调度 + 系统通知；状态变化经 alarm:changed 广播） */
    getState: () => ipcRenderer.invoke('alarm:getState'),
    pomodoroStart: (args: { config?: { workMin: number; breakMin: number; longBreakMin: number; roundsBeforeLong: number } }) =>
      ipcRenderer.invoke('alarm:pomodoroStart', args),
    pomodoroPause: () => ipcRenderer.invoke('alarm:pomodoroPause'),
    pomodoroResume: () => ipcRenderer.invoke('alarm:pomodoroResume'),
    pomodoroSkip: () => ipcRenderer.invoke('alarm:pomodoroSkip'),
    pomodoroStop: () => ipcRenderer.invoke('alarm:pomodoroStop'),
    oneshotAdd: (args: { minutes: number; label: string }) => ipcRenderer.invoke('alarm:oneshotAdd', args),
    oneshotRemove: (args: { id: string }) => ipcRenderer.invoke('alarm:oneshotRemove', args),
    scheduledAdd: (args: { hh: number; mm: number; label: string; repeatDaily: boolean }) =>
      ipcRenderer.invoke('alarm:scheduledAdd', args),
    scheduledRemove: (args: { id: string }) => ipcRenderer.invoke('alarm:scheduledRemove', args),
    scheduledToggle: (args: { id: string; enabled: boolean }) => ipcRenderer.invoke('alarm:scheduledToggle', args),
    dndSet: (args: { enabled: boolean; startMin: number; endMin: number }) => ipcRenderer.invoke('alarm:dndSet', args),
    alertsSet: (args: { voice?: boolean; voiceRate?: number; card?: boolean; trayFlash?: boolean }) =>
      ipcRenderer.invoke('alarm:alertsSet', args),
    voiceTest: () => ipcRenderer.invoke('alarm:voiceTest'),
    autoLaunchGet: () => ipcRenderer.invoke('alarm:autoLaunchGet'),
    autoLaunchSet: (args: { enabled: boolean }) => ipcRenderer.invoke('alarm:autoLaunchSet', args),
    onAlarmChanged: (callback: (snapshot: unknown) => void) => {
      const listener = (_event: unknown, snapshot: unknown) => callback(snapshot)
      ipcRenderer.on('alarm:changed', listener)
      return () => ipcRenderer.removeListener('alarm:changed', listener)
    },
  },
  data: {
    save: (key: string, data: unknown) => ipcRenderer.invoke('data:save', key, data),
    load: (key: string) => ipcRenderer.invoke('data:load', key),
    delete: (key: string) => ipcRenderer.invoke('data:delete', key),
  },
  assistant: {
    start: (options: {
      models: Array<{
        name: string
        provider: 'openai' | 'openai-compatible' | 'ollama'
        apiUrl: string
        apiKey?: string
        model: string
        temperature?: number
        maxOutputTokens?: number
      }>
      schedulerEnabled?: boolean
      approvalEnabled?: boolean
      /** 工作目录（缺省跟随知识库 Vault）；会话/任务存于该目录下 */
      workingDir?: string
      /** 注入的工具箱工具名（缺省注册全部 toolbox_*） */
      extraToolNames?: string[]
      /** 三段式权限清单（切片 E）：needsApproval 强制审批，disabled 不注册 */
      policy?: {
        needsApproval?: string[]
        disabled?: string[]
      }
      port?: number
    }) => ipcRenderer.invoke('assistant:start', options),
    stop: () => ipcRenderer.invoke('assistant:stop'),
    status: () => ipcRenderer.invoke('assistant:status'),
    run: (message: string) => ipcRenderer.invoke('assistant:run', message),
    setModels: (models: unknown[]) => ipcRenderer.invoke('assistant:setModels', models),
    switchModel: (name: string) => ipcRenderer.invoke('assistant:switchModel', name),
    providers: () => ipcRenderer.invoke('assistant:providers'),
    /** 审批墙：运行时切换审批模式（切片 D） */
    setApprovalMode: (enabled: boolean) => ipcRenderer.invoke('assistant:setApprovalMode', enabled),
    /** 审批墙：对一次审批请求回应批准/拒绝（切片 D） */
    approvalResponse: (id: string, approved: boolean) =>
      ipcRenderer.invoke('assistant:approvalResponse', id, approved),
    // 工作目录：弹出系统对话框选择（返回 canceled/path）
    pickWorkingDir: () => ipcRenderer.invoke('assistant:pickWorkingDir'),
    // 会话历史（切片 F）：workingDir 缺省跟随知识库 Vault
    historyList: (workingDir?: string) => ipcRenderer.invoke('assistant:history:list', workingDir),
    historyRead: (file: string, workingDir?: string) =>
      ipcRenderer.invoke('assistant:history:read', file, workingDir),
    historyDelete: (file: string, workingDir?: string) =>
      ipcRenderer.invoke('assistant:history:delete', file, workingDir),
    historySearch: (query: string, workingDir?: string) =>
      ipcRenderer.invoke('assistant:history:search', query, workingDir),
    // 会话管理：新建 / 恢复（以最近一次启动配置重建助手）
    sessionNew: () => ipcRenderer.invoke('assistant:session:new'),
    sessionResume: (file: string) => ipcRenderer.invoke('assistant:session:resume', file),
    // 技能预设进阶（切片 H.2）
    toolsList: () => ipcRenderer.invoke('assistant:tools:list'),
    setToolFilter: (names: string[] | null) => ipcRenderer.invoke('assistant:setToolFilter', names),
    onEvent: (callback: (e: unknown) => void) => {
      const listener = (_event: unknown, e: unknown) => callback(e)
      ipcRenderer.on('assistant:events', listener)
      return () => ipcRenderer.removeListener('assistant:events', listener)
    },
  },
  opencode: {
    /** OpenCode 本地服务（免费模型）：{available,url,version,modelCount,bridgeUrl,error} */
    status: () => ipcRenderer.invoke('opencode:status'),
    /** 可用模型列表（provider/model + free/tools/context） */
    models: () => ipcRenderer.invoke('opencode:models'),
    /** 服务重启后密码轮换：清空端点发现缓存 */
    refresh: () => ipcRenderer.invoke('opencode:refresh'),
  },
  explorer: {
    /** 开发助手：项目文件浏览与编辑（explorer:*，root+rel 每次传参 + 主进程路径校验） */
    pickRoot: () => ipcRenderer.invoke('explorer:pickRoot'),
    list: (root: string, rel: string) => ipcRenderer.invoke('explorer:list', root, rel),
    read: (root: string, rel: string) => ipcRenderer.invoke('explorer:read', root, rel),
    readBinary: (root: string, rel: string) => ipcRenderer.invoke('explorer:readBinary', root, rel),
    write: (root: string, rel: string, content: string) =>
      ipcRenderer.invoke('explorer:write', root, rel, content),
    stat: (root: string, rel: string) => ipcRenderer.invoke('explorer:stat', root, rel),
    mkdir: (root: string, rel: string) => ipcRenderer.invoke('explorer:mkdir', root, rel),
    createFile: (root: string, rel: string) => ipcRenderer.invoke('explorer:createFile', root, rel),
    rename: (root: string, rel: string, newName: string) =>
      ipcRenderer.invoke('explorer:rename', root, rel, newName),
    delete: (root: string, rel: string) => ipcRenderer.invoke('explorer:delete', root, rel),
  },
  browser: {
    /** Playwright 浏览器自动化（browser:*，headless 会话 + 受管浏览子窗口） */
    launch: (url?: string) => ipcRenderer.invoke('browser:launch', url),
    navigate: (sessionId: string, url: string) => ipcRenderer.invoke('browser:navigate', sessionId, url),
    click: (sessionId: string, selector: string) => ipcRenderer.invoke('browser:click', sessionId, selector),
    fill: (sessionId: string, selector: string, value: string) =>
      ipcRenderer.invoke('browser:fill', sessionId, selector, value),
    text: (sessionId: string) => ipcRenderer.invoke('browser:text', sessionId),
    screenshot: (sessionId: string) => ipcRenderer.invoke('browser:screenshot', sessionId),
    close: (sessionId: string) => ipcRenderer.invoke('browser:close', sessionId),
    status: () => ipcRenderer.invoke('browser:status'),
    openBrowseWindow: (url: string) => ipcRenderer.invoke('browser:openBrowseWindow', url),
    closeBrowseWindow: () => ipcRenderer.invoke('browser:closeBrowseWindow'),
  },
  secfile: {
    /** 文件保险柜（secfile:*，主密码 + AES-256-GCM 流式容器） */
    status: () => ipcRenderer.invoke('secfile:status'),
    pickDir: () => ipcRenderer.invoke('secfile:pickDir'),
    create: (arg: unknown) => ipcRenderer.invoke('secfile:create', arg),
    unlock: (password: string) => ipcRenderer.invoke('secfile:unlock', password),
    lock: () => ipcRenderer.invoke('secfile:lock'),
    pickFiles: () => ipcRenderer.invoke('secfile:pickFiles'),
    addPaths: (paths: string[]) => ipcRenderer.invoke('secfile:addPaths', paths),
    exportFile: (id: string) => ipcRenderer.invoke('secfile:exportFile', id),
    remove: (id: string) => ipcRenderer.invoke('secfile:remove', id),
    preview: (id: string) => ipcRenderer.invoke('secfile:preview', id),
    exportBundle: () => ipcRenderer.invoke('secfile:exportBundle'),
    pickBundleFile: () => ipcRenderer.invoke('secfile:pickBundleFile'),
    importBundle: (arg: unknown) => ipcRenderer.invoke('secfile:importBundle', arg),
    cancel: () => ipcRenderer.invoke('secfile:cancel'),
    /** 拖拽 File → 绝对路径（webUtils，contextIsolation 下唯一安全方式） */
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    onProgress: (callback: (p: unknown) => void) => {
      const listener = (_e: Electron.IpcRendererEvent, payload: unknown) => callback(payload)
      ipcRenderer.on('secfile:progress', listener)
      return () => ipcRenderer.removeListener('secfile:progress', listener)
    },
  },
}

contextBridge.exposeInMainWorld('electronAPI', api)

export type ElectronAPI = typeof api
