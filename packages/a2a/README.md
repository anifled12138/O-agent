# O-Agent A2A 与 MCP 接入

## 运行配置

配置 `HARNESS_AUTH_TOKEN`、持久的 `HARNESS_DATA_DIR` 和模型提供方。保留数据目录内的主密钥，或通过 `HARNESS_MASTER_SECRET` 提供稳定密钥。反向代理后设置 `O_AGENT_PUBLIC_URL=https://agent.example.org`，保留根路径并关闭 SSE 缓冲。未配置 Token 时 Agent Card 返回 503，外部任务入口拒绝调用。

使用 `Authorization: Bearer <HARNESS_AUTH_TOKEN>`。这是实例级凭据，同时授予现有管理 API 权限。只交给可信客户端。对外服务建议在网关只开放所需路径，按客户端鉴权、限流并转发实例凭据。OAuth 浏览器回调通过单次 state 验证。

外连默认仅允许公网 HTTPS。内核校验 DNS 结果并固定实际连接地址，拒绝重定向、URL 凭据、查询串、片段和跨源 Agent Card 调用地址。本地模式的 MCP 兼容字面回环地址。双实例联调可在调用端设置 `O_AGENT_LOOPBACK_ORIGINS=http://127.0.0.1:8788`，多个受信源用逗号分隔。此例外也适用于 MCP 和 OAuth，生产环境请留空。

## A2A JSON-RPC

按 [A2A 0.3.0](https://a2a-protocol.org/v0.3.0/specification/) 提供文本任务。通过 `GET /.well-known/agent-card.json` 发现服务，向 Card 的 `url` 即 `POST /api/v2/a2a/rpc` 发送以下请求，使用 `Content-Type: application/json` 和 `Accept: text/event-stream`。

```json
{
  "jsonrpc": "2.0",
  "id": "request-1",
  "method": "message/stream",
  "params": {
    "message": {
      "kind": "message",
      "messageId": "unique-message-1",
      "role": "user",
      "parts": [{ "kind": "text", "text": "列出当前工作区的文件并概述用途。" }]
    }
  }
}
```

- 每条新任务使用唯一 messageId。相同 ID 和相同内容重试返回原任务。输入限 64000 个字符。任务使用独立会话、工作区、默认模型、workspace_auto 权限及非交互运行预算。可通过 `HARNESS_A2A_MAX_CONCURRENT_SESSIONS` 配置并发上限。
- 兼容 `tasks/send` 和 `tasks/sendSubscribe`。使用上述 user 消息格式，也可省略 messageId、用 `type: "text"` 表示文本。重试时保持 `params.id`（客户端指定的任务 ID）或 `params.idempotencyKey`（优先于 messageId）不变。没有这些标识时每次创建新任务。外层 JSON-RPC id 仅用于关联响应。相同标识、不同提示词返回 -32602。重启后仍可查询原任务。
- 取消终态任务返回 -32002，`error.data.reason` 为 `task_not_cancelable`，同时提供 taskId 和 state。客户端通过 `PeerError` 暴露 HTTP 失败状态 status 和脱敏的 code、message、data。调用方可传入 AbortSignal 控制请求期限。SSE 数据损坏或帧不完整会抛出 `FrameError`。
- `message/send` 默认返回任务快照，设置 `params.configuration.blocking=true` 等待终态或需要输入。流式请求先返回任务快照，再发送 `status-update` 和 `artifact-update`。状态为 submitted、working、input-required、completed、failed 或 canceled，只有终态和 input-required 的 final 为 true。仅分块导出已落库的最终回答，按 artifactId 和 append 拼接，lastChunk 表示最后一块。text 保留原文，data 保留 JSON 对象回答，纯文本回答附带任务 ID、状态和时间戳。工作区文件、推理过程和工具轨迹不随响应发送。
- `tasks/get`、`tasks/cancel` 和 `tasks/resubscribe` 使用 `params.id` 指定任务。断开 SSE 不会取消任务。重订阅从当前快照继续，已完成任务可重读产物。预算耗尽、中断和待核实的副作用映射为 failed。取消以运行记录为准。
- 提问或审批挂起时用 `message/send` 或 `message/stream`、新的 messageId、原任务 taskId 和 contextId 回答。重试同一回答时沿用 messageId。仅接受当前会话的待处理问题或一次性审批（`allow` 或 `deny`），不能自动提高权限。服务重启后通过任务查询核对运行器恢复状态，不自动重放副作用。

### 委派外部 Agent

启用插件 `core:a2a-client`（默认开启）。向 `POST /api/v2/a2a/peers` 提交 `agentCardUrl` 和可选 `authToken`、`enabled`。Vault 加密凭据，GET 同路径只返回公开记录。注册时发现并缓存卡片，重启从缓存恢复微内核能力 `a2a_<peerId>`。禁用后重新启用会重新发现卡片。调用时按外部不可逆操作审批。

| 接口 | 作用 |
| --- | --- |
| GET /api/v2/a2a/peers/:id/health | 返回 health.healthy、health.latencyMs，失败时附带脱敏错误。Bearer 校验使用随机任务 ID 调用只读 tasks/get，并核对任务不存在的响应 |
| PUT /api/v2/a2a/peers/:id/token | 提交 authToken，验证远端后加密替换并回读，失败时保留原凭据 |
| POST /api/v2/a2a/peers/:id/toggle | 提交布尔字段 enabled |
| DELETE /api/v2/a2a/peers/:id | 卸载并删除 |
| POST /api/v2/a2a/tasks | 提交 peerId、prompt 和可选 stream，true 返回含原始任务摘要字段和状态或产物事件字段的 SSE |
| POST /api/v2/a2a/tasks/:id/continue | 仅用于 input-required 的外部委派，提交 answer 和可选 stream，复用原任务和远端上下文 |
| GET /api/v2/a2a/tasks | 最近 100 条双向映射 |
| GET /api/v2/a2a/tasks/:id | 按本地任务 ID 查询，非终态委派向外部服务核对 |
| POST /api/v2/a2a/tasks/:id/cancel | 请求取消。外部委派先发送 tasks/cancel，再通过 tasks/get 核实 canceled 状态 |

## MCP 客户端

使用 `POST /api/v2/mcp/servers` 配置 stdio 或 HTTP。HTTP 支持 `{ "name": "demo", "transport": "http", "url": "https://service.example.org/mcp", "bearerToken": "..." }`。凭据加密保存。更换目标地址时重新提供凭据。连接失败会尝试恢复旧配置。刷新使用 `POST /api/v2/mcp/servers/:id/refresh`。

在 `/api/v2/mcp/servers/:id` 下使用以下接口。目录在连接和刷新时分页读取。模型可在外部调用授权后使用 `mcp_read_<id>` 和 `mcp_prompt_<id>`。资源内容和模板结果视为外部数据。

| 相对路径 | 请求 |
| --- | --- |
| GET /resources | 列出只读资源 |
| POST /resources/read | uri 必须在目录中 |
| GET /prompts | 列出模板和参数 |
| POST /prompts/get | name 和可选 arguments 字符串映射 |

[OAuth 授权](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)使用预注册客户端和授权码 + PKCE S256。先以 `enabled: false` 保存 HTTP 服务，向 `POST /api/v2/mcp/servers/:id/oauth/start` 提交 clientId 和可选 scope。公开客户端可自动发现受保护资源元数据、授权服务器元数据或 OpenID 配置。手动配置时传 authorizationUrl、tokenUrl。使用 clientSecret 时必须显式指定这两个地址，采用 client_secret_post。

在浏览器打开响应中的 authorizationUrl。预注册回调为实例公网源加 `/oauth/mcp/callback`。state 有效期 10 分钟，单次使用，重启后需重新开始。换取令牌后自动挂载并验证服务，按 expires_in 提前刷新。没有刷新令牌时需重新授权。

## 可选 MCP Server

向 `POST /api/v2/mcp/exposure` 提交 `{"enabled":true}` 开启，GET 同路径查看生效状态。默认关闭。客户端使用 `POST /mcp` 和实例 Bearer，支持无状态 Streamable HTTP JSON 响应、initialize、notifications/initialized、ping、tools/list、tools/call。

提供 task_submit（prompt）、task_get（id）、task_cancel（id）和已启用的只读 L1 工坊工具（workshop_ 前缀）。任务提交返回任务记录，请轮询状态。此入口不直接开放终端、写文件、外部桥接或高权限工坊能力。

## 验证

在仓库根运行 `npm test -- packages/a2a v4-10-a2a-streaming`。集成测试启动两个独立的 HTTP 服务和 SQLite 数据目录，替换模型推理，并用本地 MCP/OAuth 服务验证协议交互。全仓检查使用 `npm run typecheck`、`npm test` 和 `npm run build`。
