# OpenCode 免费模型接入方案（A：知识库 AI 桥接 + B：助手直连）

> 状态：方案文档（未改代码）
> 目标版本：DevWorkbench 1.1.x
> 实测环境：Windows 11 · DevWorkbench 1.0.4 · OpenCode Desktop 2.2.5（服务 `2.2.5`）· Node 24
> 结论日期：2026-11-14

---

## 0. TL;DR

- **可行**，但不要走「官方网关 + API Key」那条路：官方文档明确免费模型只允许 OpenCode 客户端使用，其他客户端需要付费模型或 OpenCode Go。
- **可行路径是借道本机正在运行的 OpenCode 服务**（`opencode-cli serve --service`，默认 `http://127.0.0.1:<port>`，Basic 认证）。
- 关键实测发现：
  - 本地服务的 **stateless 接口 `POST /api/experimental/generate/text` 对免费模型返回 429**（`Free usage limit reached`，`retryAfterMs≈20h`，账号级）。
  - 同一账号、同一免费模型，**走 session/agent 接口 `POST /api/session/{id}/prompt` 完全可用**：有流式文本、有工具调用（`shell` / `glob` 实测成功）、有 `permission.asked` 审批事件，`cost: 0`。
  - 结论：**A 和 B 都应基于 session API 实现**，`generate/text` 只作为付费模型的快捷通道/降级项。
- 交付拆成两个互不阻塞的切片：
  - **A**：在 DevWorkbench 现有 Express（`127.0.0.1:<apiPort>`）加 `/v1/chat/completions` + `/v1/models`，翻译到本地 OpenCode session API。知识库 AI（续写/扩写/摘要/排版）零 UI 改造即可用免费模型。
  - **B**：AI 助手新增 `provider: 'opencode'` 分支，用 `OpencodeRunner` 替代 `dev-assistant-ts` 的 `App`，把 OpenCode 事件映射回现有 `assistant:events` 协议；现有渲染层、审批墙、运行状态基本不改。
- 既有 OpenAI/Ollama 路径不动，新增代码集中在 `electron/opencode/`，默认关闭、显式选 provider 才启用。

---

## 1. 现状与接入点（代码级）

| 位置 | 现状 | 对本方案的意义 |
|---|---|---|
| `src/store/assistantStore.ts:96-115` | 默认模型 `ollama` / `openai`，`AssistantModelConfig.provider` | 需要新增 `'opencode'` 并持久化 |
| `src/workspaces/settings/SettingsWorkspace.tsx:228-273` | provider 下拉只有 `ollama/openai/openai-compatible`；apiUrl/model/key 全可编辑 | B 的设置入口；A 不需要改 |
| `electron/ipc/assistant.ts:351-403` | `launchApp()` 用 `dev-assistant-ts` 的 `App.create()`；`models` 直接透传 | B 的分叉点：provider=opencode 时不建 `App`，建 `OpencodeRunner` |
| `electron/ipc/assistant.ts:405-647` | `assistant:*` IPC；事件经 `broadcast()` 发 `assistant:events` | B 复用全部 IPC 契约，只换后端 |
| `src/workspaces/assistant/AssistantWorkspace.tsx:128-180` | 渲染层消费 `assistantStreamDelta / reasoningDelta / toolCall / toolResult / status / approvalRequest` | **B 只要产出同样的事件，渲染层不用改** |
| `src/workspaces/knowledge/utils/ai.ts:47` | 知识库 AI 直接 POST `endpoint + /chat/completions`，支持 SSE | A 的消费方，零改动 |
| `electron/api-server.ts:613-644` | Express 监听 `config.host`（默认 `127.0.0.1`），端口冲突自增 | A 的挂载点；需要暴露实际端口 |
| `src/types/filesystem.d.ts:758` | `provider: 'openai' | 'openai-compatible' | 'ollama'` | 需要同步扩展 `'opencode'` |

---

## 2. 已验证的 OpenCode 本地 API 合同

### 2.1 发现与认证

- 服务发现（最可靠）：
  ```
  <opencode-cli> service status
  → http://127.0.0.1:28894
  ```
  CLI 路径（Windows 实测）：`%APPDATA%\ai.opencode.desktop\cli\<version>-x64\opencode-cli.exe`。
  macOS 预期：`~/Library/Application Support/ai.opencode.desktop/cli/<version>/opencode`。
- 认证：HTTP Basic，用户名固定 `opencode`，密码在
  `%USERPROFILE%\.config\opencode\service.json` → `{ "password": "..." }`
  （macOS/Linux 同为 `~/.config/opencode/service.json`）。
  密码可能随服务重启轮换，**每次请求前读一次，不要缓存到磁盘**。
- 健康检查：`GET /api/info` →
  ```json
  {"version":"2.2.5","pid":16332,"hostname":"...","urls":["http://127.0.0.1:28894"],"paths":{"tmp":"..."},"capabilities":{"persistentPty":true}}
  ```

### 2.2 核心端点（实测）

| 方法 | 路径 | 用途 | 关键字段 |
|---|---|---|---|
| GET | `/api/info` | 健康检查/版本 | `version`, `urls` |
| GET | `/api/model` | 模型清单 | `data[].{id,modelID,providerID,name,cost,capabilities,limit,status}` |
| GET | `/api/agent` | agent 清单 | `build/plan/general/explore/...` 及其 `permissions` |
| POST | `/api/session` | 建会话 | `{location:{directory}, model:{providerID,id,variant?}, title?, agent?, permissions?, metadata?}` |
| POST | `/api/session/{id}/prompt` | 发消息（异步） | `{text}` → 立即返回 inbox 条目；执行结果走事件 |
| POST | `/api/session/{id}/model` | 切模型 | `{model:{providerID,id}}` |
| POST | `/api/session/{id}/interrupt` | 中断 | 无 body |
| GET | `/api/session/{id}/message` | 读消息（含最终文本/工具结果） | `data[]`，`assistant.content[]` |
| GET | `/api/session?directory=...` | 列会话 | 支持 `limit/order/search/directory` |
| DELETE | `/api/session/{id}` | 删除会话 | — |
| POST | `/api/session/{id}/permission/{requestID}/reply` | 审批回传 | `{decision:"once"|"always"|"reject"}` |
| GET | `/api/event` | SSE 事件流 | `types` 参数**必须重复传**（`?types=a&types=b`），逗号串会 400 |
| POST | `/api/experimental/session/{id}/wait` | 等会话空闲 | 204 |
| POST | `/api/experimental/generate/text` | 无状态生成 | `{prompt, model}` → `{data:{text}}`；**免费模型 429** |

> ⚠️ 本地服务**没有** OpenAI 兼容路由：`/v1/*`、`/inference/openai/v1/*` 均回落到 SPA 的 `text/html`（HTTP 200）。因此 A 必须自己写桥。

### 2.3 事件流（实测样本，已裁剪）

```jsonc
{"type":"session.created","location":{"directory":"D:\\..."},"data":{"sessionID":"ses_...","title":"..."},"durable":{"seq":0}}
{"type":"session.execution.started","data":{"sessionID":"ses_..."}}
{"type":"session.step.started","data":{"sessionID":"ses_...","agent":"build","assistantMessageID":"msg_...","model":{"id":"deepseek-v4.1-flash-free","providerID":"opencode"}}}
{"type":"session.tool.input.started","data":{"sessionID":"ses_...","assistantMessageID":"msg_...","id":"call_...","name":"glob"}}
{"type":"session.tool.input.ended","data":{"sessionID":"ses_...","id":"call_..."}}
{"type":"session.tool.called","data":{"sessionID":"ses_...","id":"call_...","input":{"pattern":"**/package.json"},"executed":false}}
{"type":"session.tool.success","data":{"sessionID":"ses_...","id":"call_...","content":[{"type":"text","text":"..."}],"metadata":{"status":"completed","exit":0}}}
{"type":"session.text.delta","data":{"sessionID":"ses_...","assistantMessageID":"msg_...","ordinal":0,"delta":"..."}}
{"type":"session.text.ended","data":{"sessionID":"ses_...","assistantMessageID":"msg_...","ordinal":0}}
{"type":"permission.asked","data":{"id":"per_...","sessionID":"ses_...","action":"shell","resources":["Get-ChildItem -Force"],"save":["Get-ChildItem *"],"source":{"type":"tool","messageID":"msg_...","id":"call_..."}}}
{"type":"permission.replied","data":{...}}
{"type":"session.step.ended","data":{"assistantMessageID":"msg_...","finish":"stop","tokens":{...},"cost":0}}
{"type":"session.execution.succeeded","data":{"sessionID":"ses_..."}}
```

要点：
- **工具名只在 `session.tool.input.started` 里**，`session.tool.called/success` 只有 `id`。映射时必须自己维护 `callId → name`。
- 完成信号用 `session.execution.succeeded|failed|interrupted`；`session.idle` 在枚举里，但实测未发出（会话消息列表里会有一条 `type:"idle"` 消息）。
- SSE 是全局流（所有 location/session），**必须按 `data.sessionID` 过滤**；慢消费者会被服务端断开并丢事件，重连需自行对账（读 `/message`）。
- 心跳是注释行 `: heartbeat`，解析时忽略。

### 2.4 免费额度实测

```json
// POST /api/experimental/generate/text（opencode/deepseek-v4.1-flash-free）
{"_tag":"ProviderRequestError","providerID":"opencode","reason":"rate_limit",
 "message":"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go",
 "status":429,"retryAfterMs":72330000}
```

同一时刻，session 路径（`POST /api/session` + `/prompt`）：

```
assistant: "The current directory D:\share\DevWorkbench contains 30 files and folders..."
tokens: {input:220, output:26, cache:{read:6400}}
cost: 0
finish: "stop"
```

→ **A 的默认实现必须走 session；`generate/text` 仅作付费 provider 的快路径。**

#### 2.4.1 权限规则与免费额度的相互作用（实施期实测，重要）

建会话时的 `permissions` 会**影响免费模型的可用性**，实测矩阵（`opencode/deepseek-v4.1-flash-free`）：

| session permissions | 结果 |
|---|---|
| 不传 / `[]` | ✅ 正常回复 |
| `[{action:'shell',resource:'*',effect:'deny'}]` | ✅ 正常回复 |
| `[{action:'*',resource:'*',effect:'ask'}]` | ✅ 正常回复（无工具调用时不产生 `permission.asked`） |
| `[{action:'read',resource:'*',effect:'deny'}]` | ❌ 429 `Free usage limit reached` |
| `[{action:'*',resource:'*',effect:'deny'}]`（全 deny） | ❌ 429 同上 |
| `[{action:'*',…,'deny'}, {action:'read',…,'allow'}]` | ✅ 正常回复 |
| 12 条具体动作（含 `read`）全 deny | ❌ 429 同上 |

结论：**拒绝 `read` 会让 OpenCode 内部的上下文读取失败，并以外层 429 的形态暴露**（错误信息具有误导性）。
因此“全 deny”在这条链路里不可用，正确写法是 **全 deny + 单独放行 `read`**，再配合
“工作目录指向空目录 + prompt 硬约束 + `permission.asked` 自动 reject” 三重兜底。

`agent` 字段对免费额度无影响（`build` 与 `plan` 均可用）；桥接默认用 `build`（回答质量最好）。

---

## 3. 总体架构

```
┌──────────────────────────── DevWorkbench (Electron) ────────────────────────────┐
│                                                                                 │
│  Renderer                                                                       │
│  ├─ 知识库 AiPanel ──fetch──►  http://127.0.0.1:<apiPort>/v1/chat/completions   │
│  │                              └─ electron/opencode/bridge.ts  (方案 A)        │
│  └─ 助手 UI ◄─assistant:events── electron/ipc/assistant.ts                      │
│                                 └─ OpencodeRunner (方案 B)                      │
│                                        │                                        │
│                                 electron/opencode/client.ts                     │
│                                 (发现 / Basic 认证 / 会话 / SSE / 错误映射)        │
└────────────────────────────────────────┼────────────────────────────────────────┘
                                         │ HTTP + SSE (Basic)
                              ┌──────────▼──────────┐
                              │ OpenCode 本地服务    │  127.0.0.1:<随机端口>
                              │ opencode-cli serve  │  密码 ~/.config/opencode/service.json
                              └──────────┬──────────┘
                                         │
                              opencode / sensenova / ... 免费模型
```

设计原则：
1. **共享一个 `OpencodeClient`**，A/B 不重复实现认证、SSE、错误解析。
2. **不改 `dev-assistant-ts`**；provider≠opencode 时行为完全不变。
3. **所有能力可选降级**：OpenCode 未启动/未登录/版本不兼容时给明确报错，不影响其他 provider。

---

## 4. 共享层：`electron/opencode/client.ts`

```ts
// 建议导出的公共面
export interface OpencodeEndpoint { url: string; password: string }

export class OpencodeError extends Error {
  constructor(
    readonly status: number,            // HTTP 状态；本地连接失败用 0
    readonly tag: string,               // '_tag' 或 'network'
    message: string,
    readonly retryAfterMs?: number,
    readonly providerID?: string,
  ) { super(message) }
}

export async function discoverEndpoint(overrideUrl?: string): Promise<OpencodeEndpoint>
export class OpencodeClient {
  constructor(readonly ep: OpencodeEndpoint)
  info(): Promise<{ version: string; urls: string[] }>
  models(): Promise<OpencodeModel[]>                       // GET /api/model
  createSession(input: CreateSessionInput): Promise<SessionInfo>
  prompt(sessionID: string, text: string): Promise<void>
  switchModel(sessionID: string, ref: ModelRef): Promise<void>
  interrupt(sessionID: string): Promise<void>
  messages(sessionID: string): Promise<SessionMessage[]>
  deleteSession(sessionID: string): Promise<void>
  replyPermission(sessionID: string, requestID: string, decision: 'once'|'always'|'reject'): Promise<void>
  waitIdle(sessionID: string, timeoutMs?: number): Promise<void>   // /api/experimental/session/{id}/wait
  subscribe(types: string[], signal: AbortSignal): AsyncIterable<OpencodeEvent>
}
```

实现要点：

```ts
// 认证：每次从 service.json 读，支持手动覆盖
export async function discoverEndpoint(overrideUrl?: string) {
  const password = JSON.parse(await fsp.readFile(
    path.join(os.homedir(), '.config', 'opencode', 'service.json'), 'utf8')).password
  const url = overrideUrl?.replace(/\/+$/, '') || await readCliServiceUrl() || 'http://127.0.0.1:28894'
  return { url, password }
}

const authHeader = (ep: OpencodeEndpoint) =>
  'Basic ' + Buffer.from(`opencode:${ep.password}`).toString('base64')

// 统一错误映射：把 {_tag, message, retryAfterMs} 与网络错误归一
async function request<T>(ep, path, init): Promise<T> {
  let res: Response
  try {
    res = await fetch(ep.url + path, {
      ...init,
      headers: { Authorization: authHeader(ep), 'Content-Type': 'application/json', ...init?.headers },
    })
  } catch (e) {
    throw new OpencodeError(0, 'network', `无法连接 OpenCode 服务（${ep.url}）：${(e as Error).message}`)
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null) as any
    throw new OpencodeError(res.status, body?._tag ?? 'http', body?.message ?? `HTTP ${res.status}`,
      body?.retryAfterMs, body?.providerID)
  }
  return res.status === 204 ? (undefined as T) : res.json() as Promise<T>
}
```

SSE 解析（不要用 `EventSource`，Node 端自己解）：

```ts
export async function* parseSse(res: Response): AsyncGenerator<OpencodeEvent> {
  const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = ''
  while (true) {
    const { value, done } = await reader.read(); if (done) break
    buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n')   // 兼容 CRLF
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2)
      for (const line of frame.split('\n')) {
        if (line.startsWith(':')) continue                      // heartbeat
        if (!line.startsWith('data: ')) continue
        try { yield JSON.parse(line.slice(6)) } catch { /* 忽略坏帧 */ }
      }
    }
  }
}
```

其他约定：
- `types` 用 `URLSearchParams.append` 重复传，禁止逗号拼接。
- 超时：普通请求 15s；`prompt` 只等受理（15s）；执行完成由事件/`waitIdle` 等（默认 180s）。
- 重试：只有 `GET /api/info|/api/model|/api/session*` 做一次 500ms 重试；`createSession/prompt` **不重试**（避免重复执行工具）。

---

## 5. 方案 A：知识库 AI 桥接（OpenAI 兼容子集）

### 5.1 目标

知识库的 5 个 AI 动作（续写/扩写/纠错/摘要/排版，见 `ai.ts:3-14`）能用免费模型，**不改 `callAi`、不改 AiPanel UI**。

### 5.2 路由合同

挂载到现有 Express（`electron/api-server.ts`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | 支持 `stream: true/false`、`temperature`（忽略）、`max_tokens`（忽略） |
| GET | `/v1/models` | 把 `/api/model` 映射成 `{object:"list",data:[{id,owned_by}]}` |

鉴权：`Authorization: Bearer <key>` 或 `x-api-key: <key>`，key 等于 `storedApiKey`（DevWorkbench 自己的 API Key）。**不要**直接暴露 OpenCode 的 Basic 凭据。

```ts
// electron/opencode/bridge.ts
export function mountOpencodeBridge(app: express.Express, getApiKey: () => string, getApiPort: () => number) {
  const auth: RequestHandler = (req, res, next) => {
    const bearer = req.header('authorization')?.replace(/^Bearer\s+/i, '')
    const key = bearer || req.header('x-api-key')
    if (!key || key !== getApiKey()) return res.status(401).json(oaiError('Invalid API key', 'authentication_error'))
    next()
  }
  app.get('/v1/models', auth, async (_req, res) => { ... })
  app.post('/v1/chat/completions', auth, async (req, res) => { ... })
}
```

### 5.3 请求 → 会话的映射

1. **模型 ID**：约定 `model: "opencode/deepseek-v4.1-flash-free"` → `{providerID:'opencode', id:'deepseek-v4.1-flash-free'}`；也接受 `"sensenova/deepseek-flash"` 等任意 `provider/model`。
2. **messages 合并**（session prompt 只吃单段文本）：
   ```
   [system]
   <所有 system 消息按顺序拼接>

   [conversation]
   user: ...
   assistant: ...
   user: ...
   ```
   - 只保留最后 20 条、总字符 ≤ 48000（≈12k token）并从头裁剪；中间插 `…（前文已省略）…`。
   - 末尾追加硬约束：`只输出最终结果，不要解释，不要调用工具。`
3. **创建临时会话**：
   ```jsonc
   {
     "location": { "directory": "<系统临时目录>/devworkbench-opencode-bridge" },  // 空目录，不指向 Vault
     "model": { "providerID": "opencode", "id": "deepseek-v4.1-flash-free" },
     "title": "DevWorkbench bridge",
     "metadata": { "devworkbench": "bridge" },
     "permissions": [
       { "action": "*", "resource": "*", "effect": "deny" },
       { "action": "read", "resource": "*", "effect": "allow" }   // 必须放行 read，见 2.4.1
     ]
   }
   ```
   - 工作目录故意指向空目录：模型即使调用 `read` 也读不到用户文件。
   - `permission.asked` 一律自动 `reject`（防御性兜底）。
   - 不指定 `agent`（默认 `build`；`agent:'plan'` 也能用，但回答质量更保守）。
   - 备用：若 `generate/text` 成功（付费模型/额度恢复），优先用它（更快、不进历史），失败再回落 session。

### 5.4 流式与非流式

- `stream: false`：建会话 → `prompt` → 等 `execution.succeeded|failed` → `GET /message` 取最后一条 assistant 的 `content[].text` 拼接 → 删会话 → 返回标准 completion JSON。
- `stream: true`：建会话后**先订阅 SSE**（`session.text.delta / text.ended / execution.succeeded|failed|interrupted / permission.asked`），按 `sessionID` 过滤，把 `delta` 直接转成：
  ```
  data: {"id":"chatcmpl-...","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"..."}}]}

  ```
  结束后发 `data: [DONE]`；`finally` 里删会话。**这是真流式**（OpenCode 的 delta 是增量），无需伪流。

### 5.5 错误映射

| OpenCode 情况 | 桥返回 |
|---|---|
| 429 `Free usage limit reached` | HTTP 429，`Retry-After: ceil(retryAfterMs/1000)`，`{"error":{"type":"rate_limit_error","code":"free_usage_limit","message":"..."}}` |
| 连接失败 / 服务未启动 | HTTP 503 `{"error":{"type":"service_unavailable","message":"OpenCode 未运行，请先启动 OpenCode 桌面端"}}` |
| Basic 401 / service.json 缺失 | HTTP 503 `{"error":{"type":"configuration_error","message":"未找到 OpenCode 凭据（~/.config/opencode/service.json）"}}` |
| `execution.failed` | HTTP 502，透传 assistant 消息里的 `error.message` |
| 超时（默认 180s） | 中断会话 → HTTP 504 |

`readStream()`（`ai.ts:68-109`）只解析 `choices[0].delta.content` 与 `[DONE]`，上述格式完全兼容。

### 5.6 会话清理

- 正常路径：请求结束 `DELETE /api/session/{id}`。
- 异常/进程崩溃：启动时清扫一次：
  ```
  GET /api/session?limit=50&order=desc
  → 过滤 session.metadata?.devworkbench === 'bridge' 且 time.updated 早于 1 小时
  → DELETE
  ```
- 并发：每个请求一个会话，互不干扰；并发上限建议 2（免费模型本来就有额度）。

### 5.7 用户配置步骤

1. 启动并登录 OpenCode 桌面端。
2. 启动 DevWorkbench（确保内置 API Server 开启）。
3. 知识库 → AI 面板 → 模型设置：
   - API 端点：`http://127.0.0.1:<apiPort>/v1`（默认 3000；端口自增时以日志/设置页显示为准）
   - 模型名称：`opencode/deepseek-v4.1-flash-free`
   - API Key：DevWorkbench 的 API Key（`userData/api-config.json` 里的 `apiKey`）
4. 触发任一 AI 动作验证。

> UX 改进（可选，P2）：在 AI 面板加一个「OpenCode 免费模型」预设按钮，自动填 endpoint/model/key，并在 Settings 里显示实际 apiPort。

### 5.8 A 的已知限制

- 不支持 tools（OpenAI `tools` 字段会被忽略）→ 只适合纯文本动作。
- `temperature` / `max_tokens` 不生效（OpenCode 会话级参数不在 prompt 接口上）。
- 每次请求会在 OpenCode 里短暂创建/删除一个会话；若删除失败会留下 `DevWorkbench bridge` 标题的记录。
- 免费额度是账号级、临时的；模型可能下线（文档里有 deprecation 表）。
- 依赖 OpenCode 桌面端常驻。

---

## 6. 方案 B：AI 助手直连 OpenCode

### 6.1 目标

助手获得免费模型的**完整 agent 能力**（读文件、glob/grep、shell、编辑、审批、流式），同时保持 DevWorkbench 的 UI/IPC 契约不变。

### 6.2 模型配置扩展

```ts
// src/types/filesystem.d.ts / src/store/assistantStore.ts
provider: 'openai' | 'openai-compatible' | 'ollama' | 'opencode'
```

- `model`：`"opencode/deepseek-v4.1-flash-free"`（与 A 同一约定）。
- `apiUrl`：留空 = 自动发现；填 `http://127.0.0.1:28894` = 强制指定。
- `apiKey`：不使用（Basic 密码来自 service.json），UI 隐藏。
- 默认新增一条（不设为 active）：
  ```ts
  { name: 'opencode', provider: 'opencode', apiUrl: '', apiKey: '',
    model: 'opencode/deepseek-v4.1-flash-free', temperature: 0.7, maxOutputTokens: 2048 }
  ```

### 6.3 后端分叉

在 `electron/ipc/assistant.ts` 引入：

```ts
let backend: { kind: 'app'; app: App } | { kind: 'opencode'; runner: OpencodeRunner } | null = null
```

`launchApp()` 改为：

```ts
async function launch(options: AssistantStartInput) {
  const active = options.models.find(m => m.name === (options.activeModel ?? options.models[0]?.name))
  if (active?.provider === 'opencode') {
    const runner = new OpencodeRunner({
      endpoint: await discoverEndpoint(active.apiUrl || undefined),
      workingDir: (await resolveWorkingDir(options.workingDir)).dir!,
      model: parseModelRef(active.model),
      policy: options.policy,
      approvalEnabled: options.approvalEnabled ?? false,
      onEvent: broadcast,
    })
    await runner.start()
    return { kind: 'opencode' as const, runner }
  }
  // 原逻辑
  const app = await App.create({ ... })
  ...
  return { kind: 'app' as const, app }
}
```

所有 IPC handler 按 `backend.kind` 分支；`runBusy`、`lastStartOptions`、`currentStatus()` 复用。

```ts
function currentStatus(): AssistantStatus {
  if (backend?.kind === 'opencode') {
    const r = backend.runner
    return { running: true, port: null, url: r.endpoint.url, sessionId: r.sessionID,
      sessionFile: null, providerNames: r.providerNames, activeProvider: r.modelLabel }
  }
  // 原逻辑
}
```

### 6.4 `OpencodeRunner` 生命周期

```ts
class OpencodeRunner {
  async start() {
    await client.info()                                  // 校验连通 + 版本
    const models = await client.models()
    this.providerNames = [...new Set(models.map(m => m.providerID))]
    const s = await client.createSession({
      location: { directory: this.workingDir },
      model: this.model,
      title: `DevWorkbench · ${path.basename(this.workingDir)}`,
      metadata: { devworkbench: 'assistant' },
      permissions: policyToRuleset(this.policy, this.approvalEnabled),
    })
    this.sessionID = s.id
  }

  async run(text: string): Promise<{ success: boolean; message: string; error?: string }> {
    const ac = new AbortController()
    this.currentAbort = ac
    const done = this.waitForCompletion(ac.signal)      // 订阅 SSE，返回 Promise<RunOutcome>
    await client.prompt(this.sessionID, text)
    const outcome = await withTimeout(done, this.timeoutMs)
    return outcome
  }

  async stop() { this.currentAbort?.abort(); /* 保留会话供恢复 */ }
  async setModels(models) { await client.switchModel(this.sessionID, parseModelRef(...)) }
  async newSession() { /* create 新会话，替换 sessionID */ }
  async resume(sessionID: string) { this.sessionID = sessionID }
}
```

`waitForCompletion` 的关键逻辑：

```ts
for await (const ev of client.subscribe([
  'session.text.delta', 'session.text.ended',
  'session.reasoning.delta',
  'session.tool.input.started', 'session.tool.input.ended',
  'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'permission.asked', 'permission.replied',
  'session.step.ended',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted',
], signal)) {
  if (ev.data?.sessionID !== this.sessionID) continue
  mapEvent(ev)                                        // 见 6.5
  if (ev.type === 'session.execution.succeeded') return { success: true }
  if (ev.type === 'session.execution.failed' || ev.type === 'session.execution.interrupted') {
    return { success: false, error: await this.lastAssistantError() }
  }
}
```

最终文本：**不要**用拼接的 delta 作为 `message`，而是 `GET /message` 取最后一条 assistant 的 `content` 中所有 `type:'text'` 的 `text` 拼接（delta 有 ordinal/分片，拼接易重复/丢片）。

### 6.5 事件映射（渲染层零改动）

| OpenCode 事件 | 产出 `assistant:events` |
|---|---|
| `session.text.delta` (`data.delta`) | `{kind:'assistantStreamDelta', content}` |
| `session.reasoning.delta` (`data.delta`) | `{kind:'reasoningDelta', content}` |
| `session.tool.input.started` (`data.id/name`) | **只**记录 `callId→name`，不产生 UI 事件（避免与 called 重复） |
| `session.tool.input.ended` | v1 忽略（当前没有参数增量事件） |
| `session.tool.called` (`data.id/input`) | `{kind:'toolCall', call:{function:{name: map[callId] ?? 'tool', arguments: JSON.stringify(input)}}}` |
| `session.tool.success` (`data.content`) | `{kind:'toolResult', name: map[callId], result:{success:true, content: joinText(content)}}` |
| `session.tool.failed` | `{kind:'toolResult', name, result:{success:false, content: message}}` |
| `permission.asked` (`data.id/action/resources`) | `{kind:'approvalRequest', id: data.id, scope: 'tool:'+action, requirement:{approvalType:'one-time', dangerThreshold:'medium', validitySeconds:120}}` |
| `permission.replied` | 清理 UI（可选） |
| `session.step.ended` (`tokens/cost`) | `{kind:'status', content:'本轮完成 · tokens ...'}`（可选） |
| `session.execution.*` | `assistant:run` 的 Promise 结果 + `{kind:'status'}` |

审批回传：`assistant:approvalResponse(id, approved)` → `replyPermission(sessionID, id, approved ? 'once' : 'reject')`。超时用 `setTimeout` 自动 `reject` 并广播 `approvalTimeout`（与现有 `confirmApprovalBridge` 行为一致）。

### 6.6 权限清单映射（安全关键）

`AssistantPolicy` → OpenCode `Permission.Ruleset`（会话级，实测可覆盖 build agent 的默认 `allow *`）：

```ts
// DevWorkbench 工具名 → OpenCode action
const ACTION_MAP: Record<string, string[]> = {
  exec_command: ['shell'],
  run_hook: ['shell'],
  write_file: ['edit', 'write'],
  edit_file: ['edit', 'write'],
  read_file: ['read'],
  list_dir: ['list'],
  glob: ['glob'],
  grep: ['grep'],
}

function policyToRuleset(policy: AssistantPolicy, approvalEnabled: boolean): PermissionRule[] {
  const rules: PermissionRule[] = [{ action: '*', resource: '*', effect: 'allow' }]
  for (const tool of policy.disabled) {
    for (const a of ACTION_MAP[tool] ?? [tool]) rules.push({ action: a, resource: '*', effect: 'deny' })
  }
  if (approvalEnabled) {
    for (const tool of policy.needsApproval) {
      for (const a of ACTION_MAP[tool] ?? [tool]) rules.push({ action: a, resource: '*', effect: 'ask' })
    }
  }
  // 额外护栏：工作目录之外的文件操作一律 ask（即使模型被注入）
  rules.push({ action: 'read', resource: '!<workingDir>/**', effect: 'ask' })   // 语法待实现时按 OpenCode glob 校验
  rules.push({ action: 'edit', resource: '!<workingDir>/**', effect: 'ask' })
  return rules
}
```

实测验证过的行为：`permissions:[{action:'*',resource:'*',effect:'ask'}]` 时执行 `shell` 会发出
`permission.asked {action:'shell', resources:['Get-ChildItem -Force'], save:['Get-ChildItem *']}`，
回 `decision:'once'` 后继续执行并成功。

需要注意：
- OpenCode 的工具名与 dev-assistant 不同（`shell/edit/write/read/glob/grep/list/task/webfetch…`）；实现前先 `GET /api/agent/build` 取一份权威 `permissions` 列表。
- `disabled` 只保证“执行被拒”，模型仍能看到工具 schema；如果要求“模型不可见”，需要自定义 agent（OpenCode 配置层）——列为 P2。
- 默认 `DEFAULT_DISABLED_TOOLS = ['exec_command','run_hook']` 在 opencode 模式必须映射到 `shell`，否则 DevWorkbench 的安全基线会被绕过。

### 6.7 会话管理映射

现有 UI（`SessionHistory.tsx`）基于 `.dev-assistant-store/*.jsonl`。opencode 模式：

| 现有 IPC | opencode 实现 |
|---|---|
| `assistant:session:new` | `POST /api/session` 新建，替换 `sessionID` |
| `assistant:session:resume(file)` | 参数改为 `sessionId`；直接复用 OpenCode 会话（`POST /prompt` 即可续写） |
| `assistant:history:list` | `GET /api/session?directory=<cwd>&limit=50`，过滤 `metadata.devworkbench` |
| `assistant:history:read` | `GET /api/session/{id}/message` |
| `assistant:history:delete` | `DELETE /api/session/{id}` |
| `assistant:history:search` | `GET /api/session?search=` + 客户端过滤（或先只读最近 50 条） |

分阶段：
- **v1（推荐）**：opencode 模式下隐藏 DevWorkbench 的历史按钮，提示“会话历史在 OpenCode 客户端查看”。改动最小，避免两套历史语义打架。
- **v2**：新增 `sessionId` 参数与适配器，保留统一 UI。

会话映射持久化：在 `assistantStore` 里保存 `{ modelName, sessionId }`，重启后可恢复；会话本身在 OpenCode 的 SQLite/存储里。

### 6.8 技能 / 工具过滤 / 定时任务

- **技能预设（`AssistantSkill`）**：
  - v1：把 `skill.prompt` 前置到用户消息（`<skill>...</skill>\n\n<user>`），OpenCode 不感知“技能模式”。
  - 工具白名单（`tools`）：转换为 `permissions` allow-list（先 `deny *`，再逐项 `allow`），比现有 `setToolFilter` 更强（连 schema 都能隐藏的前提是自定义 agent，v1 至少执行侧可控）。
- **`assistant:setToolFilter`**：opencode 模式下返回 `{success:true, note:'已映射为权限清单，重启会话生效'}`，或直接不支持并给出提示。
- **Cron 集成**：
  - `runAgentTask(prompt)` → `runner.run(prompt)`（复用同一会话，占 `runBusy`）。
  - `runLlmTask(prompt)` → 临时会话（permissions 全 deny）或 `generate/text`（付费模型），不占 `runBusy`。
  - OpenCode 未运行 → 返回明确错误，不静默失败。

### 6.9 设置页 UI

`SettingsWorkspace.tsx`：

1. provider 下拉增加 `opencode`。
2. 选择 `opencode` 时：
   - 隐藏 API Key；
   - “API 端点”留空 placeholder：`自动发现（http://127.0.0.1:28894）`；
   - 新增「检测服务」按钮 → `window.electronAPI.opencode.status()` → 显示 `已连接 v2.2.5` / 错误原因；
   - 「模型」输入改为下拉（来自 `opencode.models()`），标注 `免费` / `$x/M`；
   - 显示提示：`免费模型仅在本机 OpenCode 登录态下可用；额度为账号级、临时。`
3. “设为活跃”时若助手运行中，走 `assistant:switchModel`（opencode 模式下是 `session/model`）。

新增 IPC：

```ts
// preload / filesystem.d.ts
opencode: {
  status: (url?: string) => Promise<{ success: boolean; url?: string; version?: string; error?: string }>
  models: (url?: string) => Promise<{ success: boolean; error?: string; models: OpencodeModelInfo[] }>
}
```

### 6.10 B 的失败语义

| 场景 | 表现 |
|---|---|
| OpenCode 未启动 | `assistant:start` 返回 `{success:false,error:'OpenCode 服务未运行…'}`，设置页红字 |
| service.json 缺失 | 提示 `未找到 OpenCode 凭据，请先登录 OpenCode 桌面端` |
| 模型不存在/已下线 | `createSession` 404 → 提示并从下拉里移除 |
| 免费额度 429 | 会话事件 `execution.failed`，UI 显示 `免费额度已用尽，约 X 小时后重置` |
| 事件流断开 | 自动重连一次；若期间已结束，用 `/message` 对账补最终文本 |
| 审批超时 | 自动 `reject`，广播 `approvalTimeout`（复用现有 UI） |
| 用户停止助手 | `interrupt` 当前会话 + abort SSE；不删除会话 |

---

## 7. 变更清单（文件级）

### 新增

| 文件 | 职责 |
|---|---|
| `electron/opencode/client.ts` | 发现、认证、HTTP 封装、错误归一 |
| `electron/opencode/sse.ts` | SSE 解析器（纯函数，便于单测） |
| `electron/opencode/runner.ts` | 方案 B 的 `OpencodeRunner` |
| `electron/opencode/bridge.ts` | 方案 A 的 OpenAI 兼容路由 |
| `electron/opencode/permissions.ts` | policy ↔ Permission.Ruleset 映射 |
| `electron/opencode/model-ref.ts` | `"provider/model"` 解析与展示 |
| `tests/opencode/*.test.ts` | 单测（映射、SSE、错误、prompt 合并） |

### 修改

| 文件 | 改动 |
|---|---|
| `electron/api-server.ts` | `startApiServer` 里 `mountOpencodeBridge(app, () => storedApiKey, () => currentPort)`；导出实际端口 |
| `electron/ipc/assistant.ts` | 后端分叉（App / OpencodeRunner）；`currentStatus`、`run`、`setModels`、`session:*`、`history:*`、`runAgentTask/runLlmTask` 分支 |
| `electron/ipc/index.ts` | 注册 `opencode:*` IPC |
| `electron/preload.ts` | 暴露 `opencode` 命名空间 |
| `src/types/filesystem.d.ts` | `provider` 联合类型、`OpencodeModelInfo`、`window.electronAPI.opencode` |
| `src/store/assistantStore.ts` | 默认模型加 opencode 条目；持久化 `opencodeSessionId?` |
| `src/workspaces/settings/SettingsWorkspace.tsx` | provider 选项、检测、模型下拉、提示 |
| `src/workspaces/assistant/utils/electron.ts` | `AssistantBridge` 增补（如需 `opencodeStatus`） |
| `src/workspaces/assistant/AssistantWorkspace.tsx` | 自动启动条件加 `provider === 'opencode'`（当前 `:102` 只允许 ollama/key） |
| `src/workspaces/knowledge/utils/ai.ts` | 理论上不用改；可加 `opencode` 预设（P2） |

---

## 8. 安全与隐私

1. **凭据**
   - OpenCode 密码只在主进程读取，绝不进渲染层/日志；错误信息里不要带密码。
   - A 的桥用 DevWorkbench 自己的 API Key 鉴权，避免任何本机进程都能白嫖（CORS 目前是 `*`）。
   - 建议桥只允许 `127.0.0.1` 来源（`req.socket.remoteAddress`），双保险。
2. **工具权限**
   - opencode 模式必须显式下发 `permissions`，否则 build agent 默认 `allow *`（含 shell/edit）。
   - 保持 DevWorkbench 基线：`exec_command/run_hook` → `shell: deny`；`write_file/edit_file` → `edit/write: ask`。
   - 工作目录外的文件操作建议 `ask`（OpenCode 自身也可能有交互确认，不能替代宿主策略）。
3. **数据外发**
   - 免费模型的数据策略各不相同：`big-pickle`/`iceman`/`flint`/`mimo` 等免费期可能收集数据；`beam`/`longcat` 有地区限制（含中国大陆不可用）；`nemotron-*` 是 NVIDIA 试用端点，不要提交机密。
   - 设置页在模型下拉旁展示隐私标签；默认只推荐零保留的模型（`glm-5.3-flash-free`、`deepseek-v4.1-flash-free`、`minimax-m3.1-flash-free`、`longcat-2.5-free`）。
4. **提示词注入**
   - opencode 模式沿用 DevWorkbench 的“模型输出不可信”假设；路径守卫（`assistant-path-guard.ts`）的等价能力由 OpenCode 权限 + 工作目录约束提供，需在 P1 验证越界行为。

---

## 9. 兼容性与降级

| 风险 | 处理 |
|---|---|
| OpenCode 未安装/未启动 | 检测失败 → 设置页明确提示；不影响 openai/ollama |
| 端口变化（每次启动可能不同） | 优先 `opencode-cli service status`；失败读 `apiUrl` 覆盖；再失败提示手动填 |
| service.json 不存在 | 提示登录 OpenCode；允许手动粘贴密码（存 `safeStorage`，P2） |
| API 版本漂移（2.x → 3.x） | `info.version` 做 semver 检查，`major !== 2` 时警告但允许继续；所有响应做防御式解析 |
| 免费模型下线 | 模型下拉以 `/api/model` 实时为准；设置里保存的模型失效时提示重选 |
| 额度耗尽 | 429 带 `retryAfterMs`；UI 显示重置时间 |
| 多实例 DevWorkbench | 每实例独立 SSE；会话按 `metadata` 隔离；无共享状态 |
| 事件丢失 | 重连 + `/message` 对账；最终文本永远以消息为准 |

---

## 10. 测试计划

### 10.1 单元测试（vitest，无网络）

- `model-ref.test.ts`：`"opencode/x"`、`"x"`（默认 provider）、非法输入。
- `sse.test.ts`：分片切割、heartbeat、多 `data:` 行、坏帧、CRLF。
- `prompt-merge.test.ts`：system/user/assistant 合并、长度裁剪、空消息、超长单条。
- `permissions.test.ts`：policy → ruleset（deny 优先、ask、未知工具透传）。
- `event-map.test.ts`：给定事件序列 → 期望的 `assistant:events` 序列（含 `callId→name`）。
- `bridge-errors.test.ts`：429/401/503/504 → OpenAI error JSON。

### 10.2 集成测试（需本机 OpenCode，`OPENCODE_IT=1` 才跑）

1. `discoverEndpoint()` → `/api/info` 200，版本可解析。
2. 建会话 → prompt “Say OK” → 收到 `text.delta` → `execution.succeeded` → `/message` 文本非空 → 删除。
3. 工具链路：prompt 让它 `glob package.json` → 断言 `tool.input.started(name=glob)`、`tool.called`、`tool.success`。
4. 审批链路：`permissions:[{action:'*',resource:'*',effect:'ask'}]` + shell → `permission.asked` → `reply once` → `execution.succeeded`。
5. 429 链路：`generate/text` 免费模型 → 断言 `_tag/ProviderRequestError/retryAfterMs`，并断言 session 路径仍成功。
6. 桥：起 Express → `POST /v1/chat/completions`（stream true/false）→ 断言 SSE 帧格式与最终文本。
7. 清理：桥请求后会话被删除；启动清扫能清掉遗留 `bridge` 会话。

### 10.3 手工验收

**A**
- [ ] 知识库 → 摘要/续写/纠错/排版 均能流式返回。
- [ ] 断开 OpenCode → 明确报错“OpenCode 未运行”，不卡死。
- [ ] 额度耗尽 → UI 显示 429 与重置时间。
- [ ] 请求结束后 OpenCode 里不残留 bridge 会话。

**B**
- [ ] 设置选 opencode → 检测成功 → 模型下拉有免费模型。
- [ ] 启动助手 → 发送消息 → 流式显示 → 工具调用折叠块正常。
- [ ] 审批墙：写文件/执行命令弹窗；拒绝后工具不执行；超时自动拒绝。
- [ ] 禁用 `exec_command` 后模型无法执行 shell（验证映射生效）。
- [ ] 停止/重启助手、新建会话、继续会话。
- [ ] openai/ollama provider 回归无变化。

---

## 11. 里程碑与工作量

| 阶段 | 内容 | 估时 | 验收 |
|---|---|---|---|
| **M1** | `client.ts` + `sse.ts` + `model-ref` + 单测；`opencode:status/models` IPC | 1 天 | 能检测服务、列模型 |
| **M2（A）** | `bridge.ts` + 挂载 + 错误映射 + 会话清理 + 单测/集成 | 1–1.5 天 | 知识库 5 个 AI 动作可用 |
| **M3（B-核心）** | `runner.ts` + assistant 分叉 + 事件/审批映射 + 设置页 provider | 3–4 天 | 助手足额工具调用 + 审批 |
| **M4（B-补齐）** | 会话管理、技能、Cron、错误提示、隐私标签 | 2 天 | 手工验收全绿 |
| **M5** | 文档/README、打包验证（Windows/macOS） | 1 天 | 安装包可用 |

依赖关系：M1 → M2 / M3 可并行；M4 依赖 M3。

---

## 12. 未决问题

1. **免费模型的长期可用性**：官方是“限时免费”，且 session 路径不 429 的行为可能随版本改变。需要监控 `generate/text` 与 session 的差异，A 保持双通道。
2. **会话级 `permissions` 的优先级语义**：实测“session ask”能覆盖 build 的“allow *”，但 deny 与 allow 的 glob 冲突规则需用 `/api/agent/build` 的真实规则再验证一轮。
3. **工具名全集**：`shell/edit/write/read/glob/grep/list/task/webfetch/...` 需在实现时枚举；未知工具默认映射为同 action（可能误配）。
4. **`session.tool.failed` 的 payload**：未实测到，映射时按 `content/message` 兼容处理。
5. **取消语义**：`interrupt` 后事件序列（`execution.interrupted`）需确认；UI 要能清理已流出的半截文本。
6. **多窗口/多会话并发**：同一 OpenCode 服务可承载多会话，但免费额度与速率限制是共享的；是否需要全局并发闸门。
7. **是否内置 OpenCode 检测/安装引导**：v1 只提示，不做自动安装。

---

## 附录 A. 实测命令（可复现）

```powershell
# 1) 找到服务地址
& "$env:APPDATA\ai.opencode.desktop\cli\2.2.5-x64\opencode-cli.exe" service status

# 2) 取密码（不要打印到日志）
$pw = (Get-Content "$env:USERPROFILE\.config\opencode\service.json" -Raw | ConvertFrom-Json).password
$b64 = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("opencode:$pw"))

# 3) 健康检查
curl.exe -s http://127.0.0.1:28894/api/info -H "Authorization: Basic $b64"

# 4) 模型清单
curl.exe -s http://127.0.0.1:28894/api/model -H "Authorization: Basic $b64"

# 5) 免费模型 + session（可用）
#    POST /api/session  →  POST /api/session/{id}/prompt  →  GET /api/event
# 6) 免费模型 + generate/text（当前 429）
```

## 附录 B. 免费模型清单（实测 `opencode/models`，2026-11-14）

```
opencode/beam-free                 opencode/flint-40b-free
opencode/big-pickle                opencode/glm-5.3-flash-free
opencode/deepseek-v4.1-flash-free  opencode/iceman-free
opencode/inkling-2-small-free      opencode/longcat-2.5-free
opencode/mimo-v2.6-flash-free      opencode/minimax-m3.1-flash-free
opencode/nemotron-3.5-lightning-free
opencode/nemotron-3.5-super-vl-free
```

建议默认：`opencode/deepseek-v4.1-flash-free`（零保留、工具调用实测稳定）与 `opencode/glm-5.3-flash-free`（零保留）。

## 附录 C. 事件 → UI 映射速查

```
session.text.delta        → assistantStreamDelta
session.reasoning.delta   → reasoningDelta
session.tool.input.started→ 仅缓存 callId→name（不出事件）
session.tool.called       → toolCall(arguments)
session.tool.success      → toolResult(success)
session.tool.failed       → toolResult(fail)
permission.asked          → approvalRequest
permission.replied        → 清 UI
session.execution.*       → run() resolve + status
```
