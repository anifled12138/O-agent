# Track 5 · 记忆与洞察抽屉联调

所有路径以 `/api/v2` 开头。类型沿用 `@harness/protocol` 的 `MemoryRecord`、`EvolutionInboxItem` 和 `EvolutionInboxDecision`。抽屉按当前 `sessionId` 加载。没有会话或工作区过滤条件时，列表展示本服务上的全部记录，供管理页使用。

## 洞察抽屉

1. 运行完成后异步生成候选。抽屉打开或刷新时请求 `GET /evolution/inbox?sessionId=…`，读取 `items`。默认 `status=pending`，也可指定 `accepted`、`dismissed`、`all`。不要把运行结束事件当作后台扫描完成的通知。
2. 展示 `title`、`summary`、来源和预计净收益。编辑器以 `payload.content` 为正文。`payload.staleReason=idle` 表示待审核已满 30 天，仍由用户决定。审核前不发布任何文件、不注入记忆、不发免疫提示。
3. 提交 `POST /evolution/inbox/:id/decision`。采纳传 `{"action":"accept"}`，编辑后采纳可再传 `editedTitle` 和 `editedContent`，忽略传 `{"action":"dismiss"}`。服务返回 `item`，以其中的最终状态为准。无效输入返回 400，记录不存在返回 404。已处理或文件发布冲突返回 409，刷新列表并展示 `error`。
4. 采纳后按 `payload.memoryId` 查看记忆，或用 `payload.targetPath` 定位发布的文件。预设脚本的正文就是命令，采纳只保存文件，不执行命令。采纳前核对命令和 `payload.cwd`。

| kind | 识别字段 | 采纳结果 |
| --- | --- | --- |
| `wiki_note` | `payload.entry` | SOP 保存来源会话、运行 ID 和可用的 Git 提交号。独立工作树、未合并或无法确认归属的 Git 分支默认限当前工作区 |
| `wiki_note` | `payload.recommendedForm=skill` | 冻结协议没有独立 Skill 枚举，写入 `.oagent/skills/<name>/SKILL.md`，下轮由项目上下文发现 |
| `preset_script` | `payload.recommendedForm=preset_script` | 写入 `.o-agent/presets.json`，同名冲突时保留原文件 |
| `immunity_card` | `payload.cardId` | 激活按需提示，反例过多则降级 |

自动评审以主分支已完成运行中至少一次成功且未被撤销的工具调用为依据。纯聊天不生成 SOP。轨迹扫描使用最近 500 条有效调用，默认至少 3 次重复且净收益为正。脚本和 Skill 在采纳时重新核验执行证据。关闭 `core:memory` 停止记忆注入与自动评审扫描。免疫提示由独立的 `core:failure-immunity` 控制。

## 记忆管理

| 方法与路径 | 用途 |
| --- | --- |
| `GET /memory?sessionId=…` | 返回 `memories`，包括全局、当前项目、工作区和会话。可按 `projectId`、`scope`、`status`、`pinned` 筛选 |
| `POST /memory` | JSON 必填 `scope`、`title`、`content`。可附 `sessionId` 及下列可编辑字段。默认类型为 fact，启用且未置顶。成功返回 201 和 `memory` |
| `POST /memory/recall` | 传 `sessionId` 或工作区上下文以及 `RecallMemoryRequest`，直接返回 `RecallMemoryResult`。缺少上下文时只查 user |
| `GET /memory/:id` | 读取 `memory` |
| `PATCH /memory/:id` | 可编辑 `title`、`content`、`tags`、`enabled`、`kind`、`subject`、`predicate`、`summary`、`status`、`pinned` 和时间字段。传 `{"supersede":{"content":"改用 Hono"}}` 可归档旧卡并返回同范围的新卡 |
| `GET /memory/:id/history` | `history` 按版本倒序，包含当前版本的保存快照 |
| `POST /memory/:id/restore/:version` | 以旧版本内容创建新版本 |
| `POST /memory/:id/feedback` | 提交 `{"outcome":"counterexample"}` 记录反例 |
| `DELETE /memory/:id?hard=1` | 物理删除卡片、修订、关联、FTS 索引及对应审核副本并回读校验。省略参数沿用原删除行为 |

`user` 全局生效。同一 Git 仓库的工作树共享 `project`，各自隔离 `workspace`。服务端按会话或 `workspaceDir` 解析，也兼容旧 `workspaceHash`。`session` 必须提供有效的 `sessionId`，删除会话时一起清理。标题上限 200 字符，正文 16000 字符，最多 50 个标签，每个不超过 128 字符。常见凭据在写入和索引前脱敏。

## 按需召回与常驻前缀

记忆仅作参考数据，绝不授予或更改权限、沙箱边界或审批策略。只读工具 `recall_memory` 绑定当前运行，和 HTTP 接口共用检索逻辑。必填 `query` 最多 4096 字符，按 ID 或时间查询时可传空字符串。`scope` 只缩小可见范围。`limit` 为 1 至 20，默认 5。

- 默认 `search` 只查当前生效的 active 卡，按 FTS5 和标签匹配，最多扩展一跳，仅返回前 5 条索引并累计 `retrievedCount`。寒暄或相关性不足返回 `zeroRecall: true` 和空数组。
- `read` 按 `ids` 读取正文、来源与可见关联，最多传 20 个 ID。读取累计 `usedCount` 和 `hits`。
- `history` 按关键词或 ID 查 archived 卡及替代关系，也可传 `asOf` 查指定时间生效的 active 或 archived 卡。有效时间为左闭右开区间 `[validFrom, validTo)`，记录时间由 `recordedAt` 和 `invalidatedAt` 表示。时间使用 ISO 格式，两个结束时间可传 null 清空。替代时旧卡有效期截至新卡的 `validFrom`（默认当前时间），旧卡失效时间为本次记录时间。

`prompt.contributor.memory` 只注入已置顶、生效的 preference 和 decision，按 ID 排序。运行时 `estimateTextTokens` 估算整段上限 400，包含参考声明、换行和范围标记，放不下的条目整条跳过。没有合格条目时不注入。查询、时间戳、计数和分数均不写入前缀。

人工记忆不会因闲置过期。自动经验闲置满 30 天后停用，每次历史命中增加 3 天，最长 90 天。至少两次反例且反例率达到 50% 时也会停用。`staleReason` 标明 `idle` 或 `counterexamples`，显式重新启用可恢复使用。
