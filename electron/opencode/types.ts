/**
 * OpenCode 本地服务接入的公共类型（纯类型，无运行时依赖）。
 *
 * 来源：OpenCode Desktop 2.x 的 v2 HTTP API（`opencode serve --service`）。
 * 只保留 DevWorkbench 实际消费的字段；服务端新增字段不影响这里。
 */

export interface OpencodeEndpoint {
  url: string
  password: string
}

export interface OpencodeModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface OpencodeModelCost {
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
}

export interface OpencodeModelCapabilities {
  tools?: boolean
  input?: string[]
  output?: string[]
  temperature?: boolean
}

export interface OpencodeModel {
  id: string
  modelID: string
  providerID: string
  name?: string
  type?: string
  family?: string
  capabilities?: OpencodeModelCapabilities
  cost?: OpencodeModelCost[]
  status?: string
  enabled?: boolean
  limit?: { context?: number; input?: number; output?: number }
  time?: { released?: number }
}

export interface OpencodeSessionInfo {
  id: string
  title?: string
  model?: OpencodeModelRef
  metadata?: Record<string, unknown>
  location?: { directory?: string }
  time?: { created?: number; updated?: number; busy?: number; idle?: number }
}

export interface OpencodePermissionRule {
  action: string
  resource: string
  effect: 'allow' | 'deny' | 'ask'
}

export interface OpencodeMessagePart {
  type: string
  text?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  state?: { status?: string; input?: Record<string, unknown> }
}

export interface OpencodeMessage {
  id: string
  type: string
  time?: { created?: number; streamed?: number; completed?: number }
  content?: OpencodeMessagePart[]
  text?: string
  error?: { message?: string; name?: string; data?: unknown }
}

export interface OpencodeEvent {
  id?: string
  type: string
  created?: number
  /** 事件负载；不同事件类型字段不同，消费方按 type 收窄 */
  data?: Record<string, unknown>
  location?: { directory?: string }
  durable?: { aggregateID?: string; seq?: number; version?: number }
}

export interface OpencodeCreateSessionInput {
  location: { directory: string }
  model: OpencodeModelRef
  title?: string
  agent?: string
  metadata?: Record<string, unknown>
  permissions?: OpencodePermissionRule[]
}

/** 渲染进程/设置页使用的模型摘要 */
export interface OpencodeModelInfo {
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
