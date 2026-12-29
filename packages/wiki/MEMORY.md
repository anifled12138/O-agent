# Track 5 · 记忆与洞察抽屉联调

所有路径以 `/api/v2` 开头。类型沿用 `@harness/protocol` 的 `MemoryRecord`、`EvolutionInboxItem` 和 `EvolutionInboxDecision`。抽屉按当前 `sessionId` 加载。没有会话或工作区过滤条件时，列表展示本服务上的全部记录，供管理页使用。

## 洞察抽屉

1. 运行完成后异步生成候选。抽屉打开或刷新时请求 `GET /evolution/inbox?sessionId=…`，读取 `items`。默认 `status=pending`，也可指定 `accepted`、`dismissed`、`all`。不要把运行结束事件当作后台扫描完成的通知。
2. 展示 `title`、`summary`、来源和预计净收益。编辑器以 `payload.content` 为正文。`payload.staleReason=idle` 表示待审核已满 30 天，仍由用户决定。审核前不发布任何文件、不注入记忆、不发免疫提示。
3. 提交 `POST /evolution/inbox/:id/decision`。采纳传 `{"action":"accept"}`，编辑后采纳可再传 `editedTitle` 和 `editedContent`，忽略传 `{"action":"dismiss"}`。服务返回 `item`，以其中的最终状态为准。无效输入返回 400，记录不存在返回 404。已处理或文件发布冲突返回 409，刷新列表并展示 `error`。
4. 采纳后按 `payload.memoryId` 查看项目记忆，或用 `payload.targetPath` 定位发布的文件。预设脚本的正文就是命令，采纳只保存文件，不执行命令。采纳前核对命令和 `payload.cwd`。

| kind | 识别字段 | 采纳结果 |
| --- | --- | --- |
| `wiki_note` | `payload.entry` | SOP 与避坑经验保存为项目记忆，仅同工作区相关查询可召回 |
| `wiki_note` | `payload.recommendedForm=skill` | 冻结协议没有独立 Skill 枚举，写入 `.oagent/skills/<name>/SKILL.md`，下轮由项目上下文发现 |
| `preset_script` | `payload.recommendedForm=preset_script` | 写入 `.o-agent/presets.json`，同名冲突时保留原文件 |
| `immunity_card` | `payload.cardId` | 激活按需提示，反例过多则降级 |

自动评审以主分支已完成运行中至少一次成功且未被撤销的工具调用为依据。纯聊天不生成 SOP。轨迹扫描使用最近 500 条有效调用，默认至少 3 次重复且净收益为正。脚本和 Skill 在采纳时重新核验执行证据。关闭 `core:memory` 停止记忆注入与自动评审扫描。免疫提示由独立的 `core:failure-immunity` 控制。

## 记忆管理

| 方法与路径 | 用途 |
| --- | --- |
| `GET /memory?sessionId=…` | 返回 `memories`，包括全局、当前项目和当前会话，可按 `scope` 筛选 |
| `POST /memory` | JSON 必填 `scope`、`title`、`content`。可附 `sessionId`、`tags`、`enabled`。成功返回 201 和 `memory` |
| `GET /memory/:id` | 读取 `memory` |
| `PATCH /memory/:id` | 提交要修改的 `title`、`content`、`tags` 或 `enabled`，返回新版本 |
| `GET /memory/:id/history` | `history` 按版本倒序，包含当前版本的保存快照 |
| `POST /memory/:id/restore/:version` | 以旧版本内容创建新版本 |
| `POST /memory/:id/feedback` | 提交 `{"outcome":"counterexample"}` 记录反例 |
| `DELETE /memory/:id` | 删除记录与修订历史 |

`user` 对全局生效。`project` 由服务端按会话的工作目录定位，也可传 `workspaceDir` 或 `workspaceHash`。`session` 必须提供有效的 `sessionId`，删除会话时一起清理。标题上限 200 字符，正文 16000 字符，最多 50 个标签，每个不超过 128 字符。

提示词服务 `prompt.contributor.memory` 使用运行时 `estimateTextTokens`，整段上限 1024，包含标题、换行与范围标记。按查询匹配、范围、置信度排序，放不下的条目整条跳过。各模型的实际分词可能不同。仅入选条目累计 `hits`。人工记忆不会因闲置过期，自动经验在无关请求中不计命中。读取列表或构建提示词时，自动经验闲置满 30 天后停用，每次历史命中增加 3 天，最长 90 天。至少两次反例且反例率达到 50% 时也会停用。`staleReason` 标明 `idle` 或 `counterexamples`，显式重新启用可恢复使用。
