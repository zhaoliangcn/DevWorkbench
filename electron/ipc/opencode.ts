import { ipcMain } from 'electron'
import { getApiListeningPort } from '../api-server.js'
import { OpencodeClient, discoverEndpoint, resetEndpointCache } from '../opencode/client.js'
import { sweepBridgeSessions, toModelInfo } from '../opencode/bridge.js'
import type { OpencodeModelInfo } from '../opencode/types.js'

/**
 * OpenCode 本地服务的状态/模型查询（opencode:* 命名空间）。
 *
 * 只做“发现 + 只读查询”，不在这里建会话；会话生命周期由
 * 桥接（方案 A）或 OpencodeRunner（方案 B）自己管理。
 */

export interface OpencodeStatus {
  /** 服务可用（能完成 /api/info） */
  available: boolean
  /** 服务地址（可用时） */
  url?: string
  version?: string
  /** 可用模型数 */
  modelCount?: number
  /** 桥接端点（供知识库 AI 配置），API Server 未启动时为 null */
  bridgeUrl: string | null
  error?: string
}

let swept = false

/** 启动后清扫一次遗留的桥接会话（进程崩溃/请求被强杀时兜底）；失败静默（OpenCode 可能未启动） */
function sweepOnce(): void {
  if (swept) return
  swept = true
  void (async () => {
    try {
      const endpoint = await discoverEndpoint()
      await sweepBridgeSessions(new OpencodeClient(endpoint))
    } catch {
      // OpenCode 未运行或凭据缺失：不影响其他功能
    }
  })()
}

export function registerOpencodeIpc(): void {
  sweepOnce()

  ipcMain.handle('opencode:status', async (): Promise<OpencodeStatus> => {
    const port = getApiListeningPort()
    const bridgeUrl = port ? `http://127.0.0.1:${port}/v1` : null
    try {
      const endpoint = await discoverEndpoint()
      const client = new OpencodeClient(endpoint)
      const [info, models] = await Promise.all([client.info(), client.models()])
      return {
        available: true,
        url: endpoint.url,
        version: info?.version,
        modelCount: models.length,
        bridgeUrl,
      }
    } catch (err) {
      return {
        available: false,
        bridgeUrl,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  ipcMain.handle('opencode:models', async (): Promise<{ success: boolean; models: OpencodeModelInfo[]; error?: string }> => {
    try {
      const endpoint = await discoverEndpoint()
      const client = new OpencodeClient(endpoint)
      const models = await client.models()
      return {
        success: true,
        models: models.filter((m) => (m.type ?? 'chat') === 'chat' && m.enabled !== false).map(toModelInfo),
      }
    } catch (err) {
      return {
        success: false,
        models: [],
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  // 服务重启后密码会轮换，设置页可手动触发重新发现
  ipcMain.handle('opencode:refresh', async (): Promise<boolean> => {
    resetEndpointCache()
    return true
  })
}
