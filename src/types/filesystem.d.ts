interface FileSystemHandlePermissionDescriptor {
  mode?: 'read' | 'readwrite'
}

interface FileSystemDirectoryHandle {
  name: string
  kind: 'directory'
  queryPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>
  requestPermission(descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FileSystemDirectoryHandle>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandle>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  entries(): AsyncIterableIterator<[string, FileSystemDirectoryHandle | FileSystemFileHandle]>
  [Symbol.asyncIterator](): AsyncIterableIterator<[string, FileSystemDirectoryHandle | FileSystemFileHandle]>
}

interface FileSystemFileHandle {
  name: string
  kind: 'file'
  getFile(): Promise<File>
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileStream>
}

interface FileSystemWritableFileStream extends WritableStream {
  write(data: string | Blob | ArrayBuffer | ArrayBufferView): Promise<void>
  seek(position: number): Promise<void>
  truncate(size: number): Promise<void>
}

/** 工具箱：指定时刻闹钟（HH:MM，可每日重复） */
interface ScheduledAlarmInfo {
  id: string
  hh: number
  mm: number
  label: string
  repeatDaily: boolean
  enabled: boolean
  /** 下次触发时间（epoch ms），由主进程维护 */
  nextFireAt: number
}

/** 工具箱：免打扰时段（startMin/endMin 为一天内分钟偏移，支持跨零点） */
interface DndInfo {
  enabled: boolean
  startMin: number
  endMin: number
}

/** 工具箱：增强提醒偏好（语音播报 / 桌面提醒卡 / 托盘闪烁，可分别开关） */
interface AlertPrefsInfo {
  /** 语音播报开关 */
  voice: boolean
  /** 语速：-10~10，0 为正常（Windows SAPI Rate） */
  voiceRate: number
  /** 桌面提醒卡（右下角滑入卡片）开关 */
  card: boolean
  /** 托盘图标闪烁开关 */
  trayFlash: boolean
}

/** 工具箱：闹钟提醒状态快照（alarm:changed 推送 / alarm:getState 返回） */
interface AlarmSnapshot {
  /** 番茄钟运行态；null = 未开始 */
  pomodoro: {
    phase: 'work' | 'break' | 'longBreak'
    round: number
    /** 本阶段结束时间（epoch ms），暂停期间冻结 */
    endAt: number
    pausedRemainingMs: number | null
  } | null
  oneShots: { id: string; label: string; endAt: number }[]
  /** 指定时刻闹钟列表 */
  scheduledAlarms: ScheduledAlarmInfo[]
  /** 免打扰时段配置 */
  dnd: DndInfo
  /** 增强提醒偏好 */
  alerts: AlertPrefsInfo
  config: { workMin: number; breakMin: number; longBreakMin: number; roundsBeforeLong: number }
  /** 主进程生成快照的时刻（渲染层可据此校准时钟偏差） */
  now: number
}

interface Window {
  showDirectoryPicker(options?: {
    mode?: 'read' | 'readwrite'
  }): Promise<FileSystemDirectoryHandle>
  electronAPI?: ElectronAPI
}

interface ElectronAPI {
  app: {
    getVersion: () => Promise<string>
    getPlatform: () => Promise<{ platform: string; arch: string; homedir: string }>
  }
  vault: {
    getPath: () => Promise<string | null>
    getName: () => Promise<string | null>
    select: () => Promise<{ path: string; name: string } | null>
    /** vault 监听（附录 E E.3.6）：外部文件变更推送；返回取消订阅函数 */
    onChanged: (
      callback: (change: { relPath: string; kind: 'add' | 'change' | 'unlink' }) => void,
    ) => () => void
  }
  trash: {
    list: () => Promise<{ relPath: string; name: string; mtime: number }[]>
    restore: (relPath: string) => Promise<{ path: string }>
    purge: (relPath: string) => Promise<void>
  }
  file: {
    read: (relativePath: string) => Promise<string | null>
    write: (relativePath: string, content: string) => Promise<void>
    /** 二进制附件通道（附录 E E.3.5）：base64 传输 */
    writeBinary: (relativePath: string, base64: string) => Promise<void>
    readBinary: (relativePath: string) => Promise<string | null>
    delete: (relativePath: string) => Promise<void>
    list: () => Promise<{ path: string; name: string; content: string }[]>
    export: (relativePath: string, content: string) => Promise<void>
    /** 随手记导入/导出：系统对话框存取文本文件，路径不由渲染层指定 */
    saveTextAs: (
      fileName: string,
      content: string,
      filterName?: string,
      extension?: string,
    ) => Promise<{ success: boolean; canceled: boolean; path?: string; error?: string }>
    openTextFile: (
      filterName?: string,
      extensions?: string[],
    ) => Promise<{ success: boolean; canceled: boolean; content: string; path?: string; error?: string }>
    /** 复制文本到系统剪贴板（主进程 clipboard，规避渲染层 navigator.clipboard 的权限/焦点限制） */
    copyText: (text: string) => Promise<{ success: boolean; error?: string }>
  }
  dir: {
    list: () => Promise<string[]>
    create: (relativePath: string) => Promise<void>
    delete: (relativePath: string) => Promise<void>
  }
  ssh: {
    connect: (
      connectionId: string,
      config: { host: string; port: number; username: string; password?: string; privateKey?: string },
    ) => Promise<{ success: boolean; error?: string }>
    disconnect: (connectionId: string) => Promise<{ success: boolean; error?: string }>
    exec: (connectionId: string, command: string) => Promise<{
      success: boolean
      stdout?: string
      stderr?: string
      code?: number
      error?: string
    }>
    openShell: (connectionId: string, cols: number, rows: number) => Promise<{ success: boolean }>
    shellWrite: (connectionId: string, data: string) => Promise<{ success: boolean; error?: string }>
    shellResize: (connectionId: string, cols: number, rows: number) => Promise<{ success: boolean }>
    onShellData: (connectionId: string, callback: (data: string) => void) => void
    onShellError: (connectionId: string, callback: (error: string) => void) => void
    onShellClose: (connectionId: string, callback: () => void) => void
  }
  system: {
    checkEnv: (envType: string) => Promise<{ name: string; installed: boolean; version?: string }>
    checkPort: {
      (port: number): Promise<{
        port: number
        protocol: string
        pid?: number
        processName?: string
        state?: string
      } | null>
      (port: number, host: string): Promise<boolean>
    }
    getLocalIps: () => Promise<string[]>
    killProcess: (pid: number) => Promise<boolean>
    listProcesses: () => Promise<{ success: boolean; raw: string; kind: string; error?: string }>
    checkMirror: (url: string) => Promise<{
      url: string
      available: boolean
      statusCode: number | null
      responseTime: number
      error?: string
    }>
  }
  docker: {
    /** 附录 B.6.1：Docker 管理面板 */
    check: () => Promise<{ available: boolean; version?: string; error?: string }>
    containers: () => Promise<{ success: boolean; raw: string; error?: string }>
    images: () => Promise<{ success: boolean; raw: string; error?: string }>
    logs: (id: string, tail?: number) => Promise<{ success: boolean; logs: string; error?: string }>
    action: (action: string, id: string) => Promise<{ success: boolean; error?: string }>
  }
  envfile: {
    /** 附录 B.6.3：.env 管理器 */
    pick: () => Promise<{
      success: boolean
      canceled: boolean
      files: { path: string; name: string }[]
    }>
    read: (filePath: string) => Promise<{ success: boolean; raw: string; error?: string }>
  }
  smb: {
    /** SMB 共享管理（smb:* 命名空间） */
    check: () => Promise<{ available: boolean; platform: string; isAdmin?: boolean; error?: string }>
    list: () => Promise<{ success: boolean; raw: string; platform: string; error?: string }>
    create: (args: { name: string; path: string; remark?: string; readonly?: boolean; users?: string }) =>
      Promise<{ success: boolean; error?: string }>
    delete: (name: string) => Promise<{ success: boolean; error?: string }>
    pickDir: () => Promise<{ success: boolean; canceled: boolean; path: string }>
  }
  secvault: {
    /** 附录 B.7：凭据保险库 */
    status: () => Promise<{ initialized: boolean; entryCount: number }>
    init: (password: string) => Promise<{ success: boolean; error?: string }>
    verify: (password: string) => Promise<{
      success: boolean
      verified: boolean
      error?: string
    }>
    list: (password: string) => Promise<{
      success: boolean
      entries: { id: string; name: string; kind: string; createdAt: string }[]
      error?: string
    }>
    get: (password: string, id: string) => Promise<{
      success: boolean
      value: string
      error?: string
    }>
    put: (
      password: string,
      payload: { id?: string; name: string; kind: string; value: string }
    ) => Promise<{ success: boolean; error?: string }>
    del: (password: string, id: string) => Promise<{ success: boolean; error?: string }>
  }
  http: {
    /** 附录 F F.2：HTTP 请求经主进程发出（绕 CORS），二进制响应 base64 回传 */
    request: (args: {
      url: string
      method?: string
      headers?: Record<string, string>
      body?: string
      timeoutMs?: number
    }) => Promise<{
      success: boolean
      status: number | null
      statusText: string
      headers: Record<string, string>
      /** 文本为 utf8 原文；二进制为 base64（bodyIsBase64=true） */
      body: string
      bodyIsBase64: boolean
      durationMs: number
      error?: string
    }>
  }
  webhook: {
    /** 附录 F F.3：Webhook 接收器 */
    list: () => Promise<{
      listening: boolean
      port: number | null
      enabled: boolean
      events: {
        id: string
        method: string
        path: string
        headers: Record<string, string>
        body: string
        receivedAt: number
      }[]
    }>
    setEnabled: (enabled: boolean) => Promise<{
      listening: boolean
      port: number | null
      enabled: boolean
      error?: string
    }>
    clear: () => Promise<boolean>
    /** 实时推送订阅；返回取消订阅函数 */
    onReceived: (callback: (ev: {
      id: string
      method: string
      path: string
      headers: Record<string, string>
      body: string
      receivedAt: number
    }) => void) => () => void
  }
  cron: {
    /** 附录 F F.4b：Cron 触发调度器 */
    getTasks: () => Promise<{
      tasks: {
        id: string
        name: string
        expr: string
        target:
          | { type: 'http'; url: string; method?: string; headers?: Record<string, string>; body?: string }
          | { type: 'script'; command: string }
          | { type: 'agent'; prompt: string }
        enabled: boolean
        lastRunAt?: number
      }[]
      logs: {
        id: string
        taskId: string
        taskName: string
        target: string
        ok: boolean
        detail: string
        at: number
      }[]
    }>
    setTasks: (tasks: unknown[]) => Promise<{ success: boolean; error?: string }>
    trigger: (taskId: string) => Promise<{ success: boolean; error?: string }>
    clearLogs: () => Promise<boolean>
    /** 触发日志实时推送订阅；返回取消订阅函数 */
    onLog: (callback: (entry: {
      id: string
      taskId: string
      taskName: string
      target: string
      ok: boolean
      detail: string
      at: number
    }) => void) => () => void
  }
  redis: {
    /** 附录 F F.5：Redis 客户端 */
    connect: (args: { id: string; host: string; port: number; password?: string; db?: number }) => Promise<{
      success: boolean
      version?: string
      error?: string
    }>
    exec: (id: string, command: string) => Promise<{
      success: boolean
      value?: unknown
      elapsedMs?: number
      error?: string
    }>
    scan: (id: string, cursor: string, match: string, count: number) => Promise<{
      success: boolean
      cursor?: string
      keys?: string[]
      error?: string
    }>
    disconnect: (id: string) => Promise<{ success: boolean }>
  }
  sqlite: {
    /** 附录 F F.6：SQLite 浏览器 */
    check: () => Promise<{ available: boolean; error?: string }>
    open: () => Promise<{ success: boolean; canceled?: boolean; filePath?: string; name?: string; error?: string }>
    tables: () => Promise<{ success: boolean; tables?: { name: string; type: string }[]; error?: string }>
    columns: (table: string) => Promise<{ success: boolean; columns?: { name: string; type: string; pk: boolean }[]; error?: string }>
    rows: (table: string, where: string, page: number) => Promise<{
      success: boolean
      rows?: Record<string, unknown>[]
      columns?: string[]
      total?: number
      page?: number
      pageSize?: number
      error?: string
    }>
    exec: (sql: string) => Promise<{
      success: boolean
      rows?: Record<string, unknown>[]
      columns?: string[]
      changes?: number
      error?: string
    }>
    close: () => Promise<{ success: boolean }>
  }
  iconconvert: {
    /** 工具箱：图标格式转换 */
    open: () => Promise<
      | { canceled: true }
      | {
          canceled: false
          path: string
          name: string
          size: number
          format: 'png' | 'jpeg' | 'webp' | 'gif' | 'bmp' | 'ico' | 'icns'
          width: number
          height: number
          previewDataUrl: string
        }
    >
    generate: (args: { path: string; target: 'ico' | 'icns' | 'png'; sizes?: number[] }) => Promise<{
      items: { name: string; size: number | null; base64: string; dataUrl: string }[]
      suggestedName: string
    }>
    save: (args: { items: { name: string; base64: string }[]; defaultDir?: string }) => Promise<{
      canceled: boolean
      saved: string[]
    }>
  }
  pdf: {
    /** 工具箱：PDF 工具（pdf:* 命名空间；路径须来自本会话对话框选择，主进程仅 IO 壳） */
    pickFiles: () => Promise<{
      canceled: boolean
      files?: { path: string; name: string; size: number }[]
    }>
    pickPdf: () => Promise<
      | { canceled: true }
      | { canceled: false; path: string; name: string; size: number; pageCount: number | null }
    >
    pickImages: () => Promise<{
      canceled: boolean
      files?: { path: string; name: string; size: number }[]
    }>
    readBytes: (args: { path: string }) => Promise<{ base64: string; size: number }>
    savePdf: (args: { base64: string; suggestedName: string }) => Promise<{
      canceled: boolean
      saved?: string
    }>
    saveFiles: (args: { items: { name: string; base64: string }[] }) => Promise<{
      canceled: boolean
      saved: string[]
    }>
    imagesToPdf: (args: { paths: string[]; pageSize: 'auto' | 'a4' }) => Promise<{
      canceled: boolean
      saved?: string
      pages?: number
    }>
  }
  alarm: {
    /** 工具箱：闹钟提醒（alarm:* 命名空间；调度在主进程，状态经 alarm:changed 推送） */
    pomodoroStart: (args: {
      config?: { workMin: number; breakMin: number; longBreakMin: number; roundsBeforeLong: number }
    }) => Promise<AlarmSnapshot>
    pomodoroPause: () => Promise<AlarmSnapshot>
    pomodoroResume: () => Promise<AlarmSnapshot>
    pomodoroSkip: () => Promise<AlarmSnapshot>
    pomodoroStop: () => Promise<AlarmSnapshot>
    oneshotAdd: (args: { minutes: number; label: string }) => Promise<AlarmSnapshot>
    oneshotRemove: (args: { id: string }) => Promise<AlarmSnapshot>
    scheduledAdd: (args: { hh: number; mm: number; label: string; repeatDaily: boolean }) => Promise<AlarmSnapshot>
    scheduledRemove: (args: { id: string }) => Promise<AlarmSnapshot>
    scheduledToggle: (args: { id: string; enabled: boolean }) => Promise<AlarmSnapshot>
    dndSet: (args: { enabled: boolean; startMin: number; endMin: number }) => Promise<AlarmSnapshot>
    /** 更新增强提醒偏好（部分字段合并保存），返回新快照 */
    alertsSet: (args: { voice?: boolean; voiceRate?: number; card?: boolean; trayFlash?: boolean }) => Promise<AlarmSnapshot>
    /** 语音播报测试（忽略开关直接播报当前语速） */
    voiceTest: () => Promise<AlarmSnapshot>
    /** 开机自启（登录启动项）当前状态 */
    autoLaunchGet: () => Promise<boolean>
    autoLaunchSet: (args: { enabled: boolean }) => Promise<boolean>
    getState: () => Promise<AlarmSnapshot>
    onAlarmChanged: (callback: (snapshot: AlarmSnapshot) => void) => () => void
  }
  backup: {
    /** 工具箱：文件夹备份（backup:* 命名空间；源/目标路径须来自本会话对话框选择） */
    pickSource: () => Promise<{
      canceled: boolean
      path?: string
      name?: string
      /** 主进程生成的默认备份名（源目录名 + 时间戳） */
      suggestedName?: string
    }>
    pickTarget: () => Promise<{ canceled: boolean; path?: string }>
    estimate: (args: { sourcePath: string; excludes?: BackupExcludesInput }) => Promise<{
      fileCount: number
      totalBytes: number
      skippedFiles: number
      skippedDirs: number
      skippedSymlinks: number
      errorCount: number
    }>
    run: (args: {
      sourcePath: string
      targetDir: string
      backupName: string
      excludes?: BackupExcludesInput
      overwrite?: boolean
      /** 备份后压缩为 zip（完成后移除临时文件夹） */
      zip?: boolean
    }) => Promise<{
      canceled?: boolean
      /** zip 模式下为压缩包路径，否则为备份文件夹路径 */
      destPath: string
      /** 压缩包路径（未勾选 zip 时为 null） */
      zipPath?: string | null
      totalFound: number
      copied: number
      copiedBytes: number
      skippedFiles: number
      skippedDirs: number
      skippedSymlinks: number
      errors: string[]
      durationMs: number
    }>
    cancel: () => Promise<boolean>
    /** 复制进度实时推送（约 250ms 节流）；返回取消订阅函数 */
    onProgress: (callback: (p: BackupProgress) => void) => () => void
  }
  archive: {
    /** 工具箱：文件解压（archive:* 命名空间；路径须来自本会话对话框选择，主进程仅 IO 壳） */
    pick: () => Promise<
      | { canceled: true }
      | { canceled: false; path: string; name: string; size: number }
    >
    pickTarget: () => Promise<{ canceled: boolean; path?: string; name?: string }>
    readBytes: () => Promise<{ base64: string; size: number; name: string }>
    writeStart: (args: { conflict: 'overwrite' | 'skip' | 'rename' }) => Promise<{ opId: string }>
    writeBatch: (args: {
      opId: string
      items: { path: string; kind: 'file' | 'dir'; base64?: string }[]
    }) => Promise<{
      written: number
      skipped: number
      renamed: number
      overwritten: number
      dirs: number
      canceled: boolean
    }>
    finish: (args: { opId: string; abort?: boolean }) => Promise<ArchiveSummary>
    cancel: () => Promise<boolean>
  }
  data: {
    save: (key: string, data: unknown) => Promise<boolean>
    load: (key: string) => Promise<unknown>
    delete: (key: string) => Promise<boolean>
  }
  assistant: {
    start: (options: {
      models: AssistantModelConfig[]
      /** 活跃模型名（渲染端选择器）；缺省用 models 首个 */
      activeModel?: string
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
    }) => Promise<{ success: boolean; error?: string; status: AssistantStatus | null }>
    stop: () => Promise<{ success: boolean; error?: string }>
    status: () => Promise<AssistantStatus>
    run: (message: string) => Promise<{ success: boolean; message: string; error?: string }>
    setModels: (models: unknown[]) => Promise<{ success: boolean; error?: string }>
    switchModel: (name: string) => Promise<boolean>
    providers: () => Promise<string[]>
    /** 审批墙：运行时切换审批模式（切片 D） */
    setApprovalMode: (enabled: boolean) => Promise<{ success: boolean; enabled?: boolean; error?: string }>
    /** 审批墙：对一次审批请求回应批准/拒绝（切片 D） */
    approvalResponse: (id: string, approved: boolean) => Promise<{ success: boolean; error?: string }>
    /** 工作目录：弹出系统对话框选择（返回 canceled/path） */
    pickWorkingDir: () => Promise<{ success: boolean; canceled: boolean; path: string }>
    /** 会话历史（切片 F）：Trajectory 事件流查看；workingDir 缺省跟随知识库 Vault */
    historyList: (workingDir?: string) => Promise<{
      success: boolean
      error?: string
      sessions: { sessionId: string; file: string; mtimeMs: number; size: number }[]
    }>
    historyRead: (file: string, workingDir?: string) => Promise<{ success: boolean; error?: string; events: AssistantHistoryEvent[] }>
    historyDelete: (file: string, workingDir?: string) => Promise<{ success: boolean; error?: string }>
    historySearch: (query: string, workingDir?: string) => Promise<{
      success: boolean
      error?: string
      results: { sessionId: string; file: string; mtimeMs: number; hits: { timestamp: string; type: string; snippet: string }[] }[]
    }>
    /** 会话管理：开启新会话（以最近一次启动配置重建助手） */
    sessionNew: () => Promise<{ success: boolean; error?: string; status: AssistantStatus | null }>
    /** 会话管理：恢复历史会话（续写原轨迹文件，由上游回放历史事件重建上下文） */
    sessionResume: (file: string) => Promise<{
      success: boolean
      error?: string
      status: AssistantStatus | null
      /** 历史对话消息条数（0=空会话） */
      replayed?: number
    }>
    /** 技能预设进阶（切片 H.2）：工具清单与运行时工具子集 */
    toolsList: () => Promise<{ success: boolean; error?: string; names: string[] }>
    setToolFilter: (names: string[] | null) => Promise<{ success: boolean; error?: string }>
    onEvent: (callback: (e: unknown) => void) => () => void
  }
  explorer: {
    /** 开发助手：项目文件浏览与编辑；root+rel 每次传参，主进程校验路径不越界 */
    pickRoot: () => Promise<{
      success: boolean
      canceled: boolean
      root: string | null
      name: string | null
    }>
    list: (root: string, rel: string) => Promise<{ success: boolean; entries?: ExplorerEntry[]; error?: string }>
    read: (root: string, rel: string) => Promise<ExplorerReadResult>
    readBinary: (root: string, rel: string) => Promise<{
      success: boolean
      mime?: string
      base64?: string
      size?: number
      mtime?: number
      error?: string
    }>
    write: (root: string, rel: string, content: string) => Promise<{
      success: boolean
      size?: number
      mtime?: number
      error?: string
    }>
    stat: (root: string, rel: string) => Promise<{
      success: boolean
      kind?: 'file' | 'dir'
      size?: number
      mtime?: number
      error?: string
    }>
    mkdir: (root: string, rel: string) => Promise<{ success: boolean; error?: string }>
    createFile: (root: string, rel: string) => Promise<{ success: boolean; error?: string }>
    rename: (root: string, rel: string, newName: string) => Promise<{ success: boolean; error?: string }>
    delete: (root: string, rel: string) => Promise<{ success: boolean; error?: string }>
  }
  browser: {
    /** Playwright 浏览器自动化：启动/复用 headless 会话（无会话时启动，有 url 则导航） */
    launch: (url?: string) => Promise<{ success: boolean; sessionId?: string; channel?: string; title?: string; error?: string }>
    navigate: (sessionId: string, url: string) => Promise<{ success: boolean; title?: string; url?: string; error?: string }>
    click: (sessionId: string, selector: string) => Promise<{ success: boolean; error?: string }>
    fill: (sessionId: string, selector: string, value: string) => Promise<{ success: boolean; error?: string }>
    text: (sessionId: string) => Promise<{ success: boolean; text?: string; error?: string }>
    screenshot: (sessionId: string) => Promise<{ success: boolean; pngBase64?: string; error?: string }>
    close: (sessionId: string) => Promise<{ success: boolean; error?: string }>
    status: () => Promise<{
      activeId: string | null
      browseWindowOpen: boolean
      sessions: { id: string; channel: string; url: string; title: string }[]
    }>
    /** 受管浏览子窗口：无 preload 的独立 BrowserWindow 承载日常浏览 */
    openBrowseWindow: (url: string) => Promise<{ success: boolean; error?: string }>
    closeBrowseWindow: () => Promise<{ success: boolean; error?: string }>
  }
  secfile: {
    /** 文件保险柜状态：exists=已创建，unlocked=会话密钥在内存 */
    status: () => Promise<SecFileStatus>
    pickDir: () => Promise<string | null>
    create: (arg: { dir: string; password: string; autoLockMin: number }) => Promise<{ ok: boolean; error?: string; status?: SecFileStatus }>
    unlock: (password: string) => Promise<{ ok: boolean; error?: string; status?: SecFileStatus }>
    lock: () => Promise<{ ok: boolean }>
    pickFiles: () => Promise<string[]>
    addPaths: (paths: string[]) => Promise<{ ok: boolean; added: string[]; errors: string[]; status?: SecFileStatus }>
    exportFile: (id: string) => Promise<{ ok: boolean; error?: string }>
    remove: (id: string) => Promise<{ ok: boolean; error?: string; status?: SecFileStatus }>
    preview: (id: string) => Promise<{ ok: boolean; error?: string; name?: string; kind?: 'text' | 'image'; mime?: string; base64?: string }>
    exportBundle: () => Promise<{ ok: boolean; error?: string }>
    pickBundleFile: () => Promise<string | null>
    importBundle: (arg: { bundlePath: string; dir: string; password: string }) => Promise<{ ok: boolean; error?: string; count?: number; status?: SecFileStatus }>
    cancel: () => Promise<{ ok: boolean }>
    getPathForFile: (file: File) => string
    onProgress: (callback: (p: SecFileProgress) => void) => () => void
  }
  opencode: {
    /** OpenCode 本地服务（免费模型）：状态 / 模型清单 / 重新发现 */
    status: () => Promise<OpencodeStatus>
    models: () => Promise<{ success: boolean; models: OpencodeModelInfo[]; error?: string }>
    refresh: () => Promise<boolean>
  }
}

/** 文件保险柜列表条目（仅解锁态可得，name 已解密） */
interface SecFileEntryView {
  id: string
  name: string
  size: number
  addedAt: string
}

interface SecFileStatus {
  exists: boolean
  unlocked: boolean
  dir: string | null
  autoLockMin: number
  entries: SecFileEntryView[]
}

/** secfile:progress 推送负载 */
interface SecFileProgress {
  op: 'add' | 'export' | 'bundle' | 'autolock'
  name?: string
  pct?: number
  done?: boolean
}

/** explorer:list 目录条目（relPath 相对项目根，'/' 分隔） */
interface ExplorerEntry {
  name: string
  relPath: string
  kind: 'file' | 'dir'
  size: number
}

/** backup:* 排除规则输入（files/dirs 精确名；patterns 通配符 * ** ?） */
interface BackupExcludesInput {
  files?: string[]
  dirs?: string[]
  patterns?: string[]
}

/** backup:progress 实时进度（phase=scan 时 total/copied 无意义） */
interface BackupProgress {
  phase: 'scan' | 'copy' | 'zip'
  total: number
  copied: number
  /** 当前处理的相对路径 */
  current: string
}

/** archive:finish 汇总结果（写入统计 + 清理数量；errors 为逐条失败信息，最多 50 条） */
interface ArchiveSummary {
  written: number
  overwritten: number
  skipped: number
  renamed: number
  dirs: number
  writtenBytes: number
  errors: string[]
  errorCount: number
  /** abort 时回收的文件 + 空目录数量 */
  cleaned: number
  canceled: boolean
}

/** explorer:read 结果：text 可编辑 / binary 二进制（非图片走占位）/ tooLarge 超文本上限 */
interface ExplorerReadResult {
  success: boolean
  kind?: 'text' | 'binary' | 'tooLarge'
  content?: string
  size?: number
  mtime?: number
  error?: string
}

interface AssistantStatus {
  running: boolean
  port: number | null
  url: string | null
  sessionId: string | null
  /** 当前会话文件绝对路径（会话管理：历史列表标记/保护当前会话） */
  sessionFile: string | null
  providerNames: string[]
  activeProvider: string | null
}

/** 会话历史事件（切片 F，对齐 dev-assistant-ts SessionEvent 结构化子集） */
interface AssistantHistoryEvent {
  type:
    | 'user_message'
    | 'assistant_message'
    | 'system_message'
    | 'tool_call_request'
    | 'tool_result'
    | 'context_compression'
    | 'summary_saved'
  timestamp: string
  content?: string
  name?: string
  success?: boolean
  arguments?: unknown
  beforeTokens?: number
  afterTokens?: number
  level?: number
}

interface AssistantModelConfig {
  name: string
  provider: 'openai' | 'openai-compatible' | 'ollama' | 'opencode'
  apiUrl: string
  apiKey: string
  model: string
  temperature: number
  maxOutputTokens: number
}

/** OpenCode 本地服务状态（渲染层只读摘要） */
interface OpencodeStatus {
  available: boolean
  url?: string
  version?: string
  modelCount?: number
  bridgeUrl: string | null
  error?: string
}

/** OpenCode 免费模型摘要（设置页选择用） */
interface OpencodeModelInfo {
  id: string
  providerID: string
  modelID: string
  name: string
  free: boolean
  tools: boolean
  context: number
  output: number
  status: string
}
