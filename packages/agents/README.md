# 子代理服务与模型调度

`core:subagent` 挂载后，`agents.runner` 同时支持主循环的函数调用和 `SubagentOrchestratorService`。HTTP 接口沿用服务端的会话认证。

## 角色

- `GET /api/v2/agents/roles` 返回 `{ roles }`。POST 同一路径创建角色。单个角色支持 GET、PUT、PATCH、DELETE，路径末尾追加角色 ID。内置角色可以修改，不能删除。
- 角色的 `maxTokens` 是单次子任务累计输入和输出预算。模型的 `maxTokens` 仍表示单次请求的输出上限。任务只允许下调角色的 `maxTokens`、`maxSteps` 和 `timeoutMs`，各任务独立计量。
- `researcher` 和 `reviewer` 默认只读。`implementer` 和 `tester` 默认可写，分别要求可审阅的改动（`requireDiff`）和实际验证（`requireTests`）。新角色默认不设步数、Token 和时长上限。显式预算和父任务停止信号始终生效。
- 新建角色省略 `allowedTools`、传入 `[]` 或 `["*"]` 时，每步从当前已挂载工具中选择该模式兼容的全部工具。四个内置预设默认使用 `["*"]`。已有角色的显式列表会保留，更新时可用 `PATCH` 设置为 `["*"]`。
- 显式列表按工具名精确匹配，例如 `["lsp_diagnostics", "custom_mcp_read"]`。名称须匹配 `/^[a-zA-Z0-9_.:-]{1,128}$/`，仅单独的 `*` 表示全部，不能按前缀通配。列表中包含 `*` 时按全部处理。
- 两种模式都排除 `run-bound` 工具及 `spawn_subagent`、`message_subagent`、`ask_user`、`update_plan`、`render_ui`、`fs_write`、`cap_search`、`cap_forge_l1`。只读角色仅能调用声明为 `read_only` 的工具。MCP 等外部读取仍受会话权限约束。
- 通过 `providerId`、`modelId`、`defaultEffort` 绑定模型。未指定时，内置角色在同一供应商的已启用模型中按工具支持、推理能力、上下文和输出规模选择模型。调研优先使用较轻量的模型。未匹配时沿用主模型。

## 派发与审阅

向 `POST /api/v2/sessions/:id/subagents` 提交单项任务或非空批次。主模型也可以用相同参数调用 `spawn_subagent`。

```json
{
  "async": true,
  "tasks": [
    { "role": "implementer", "task": "实现解析器，补充边界测试", "maxSteps": 20 },
    { "role": "reviewer", "task": "检查当前版本的输入约束" }
  ]
}
```

同步调用返回任务记录，异步调用返回 taskId 并经 session_inbox 唤醒。GET 同一路径返回 `{ tasks }`，含执行状态、用量、推理决策、验证命令退出码和输出摘要。只有 `status === "completed"` 表示成功。显式预算耗尽时返回 `budget_exhausted`。模型输出中断时续写文本，未完成的工具批次需重新生成后才执行。大工具输出完整写入父工作区 `.o-artifacts/`，预览包含完整文件路径。

可写任务要求会话绑定本节点上的 Git 仓库根目录，并且有已提交的 HEAD。每次执行都创建新工作树，未提交的主目录改动不参与。文件、命令、浏览器、MCP 和插件调用均遵循会话权限策略，高危命令仍需审批。待审批项可在会话详情的 `pendingApprovals` 查看。工作树隔离 Git 文件改动，命令的系统隔离取决于现有终端插件配置。清理工作树无法撤销浏览器或外部服务的副作用。

失败或取消时清理任务工作树和私有分支。成功时保留未提交改动，由主代理依据 `worktreePath`、`diff.baseSha`、`diff.files` 与 `diff.patch` 审阅。文本补丁完整保留。Git 文本审阅省略二进制内容时 `diff.truncated` 为 true，同时提供完整的 `diff.binaryPatch`。不会自动提交或合并。

向 `POST /api/v2/sessions/:id/subagents/:taskId/cancel` 请求取消运行中的同步或异步子任务。请使用 GET 列表中的执行 ID。取消后返回 `{ "ok": true, "status": "cancelled" }`，列表中的 `endedAt` 记录取消时间。会话或任务不存在时返回 404，任务已结束或当前没有可取消的执行时返回 409。工作树清理失败会写入任务的 `error` 字段。

## 宿主调用并行任务与合并

本地宿主可通过 `agents.fanout` 服务调用 `runFanOutSubagents`。调用方提供每项任务的角色、提示和模型，以及父任务剩余的 `parentBudget` 和授权函数 `authorize`。服务会额外检查会话权限。这个入口不增加首轮工具，也不改变 `spawn_subagent` 的审阅流程。

默认并发数取自宿主机可用并行度。按请求从父任务的共享池预留步数和 Token，收到实际用量后释放余量。为排队任务保留首次执行机会。排队时间计入共同截止时间。只有角色允许且通过父任务授权的工具才能执行。结果按输入顺序返回，包含各项的 `budget`、验证命令记录 `tests`、审阅结果 `diff` 和合并结果 `merge`。批次结果由宿主接收，不写入独立派发任务的历史列表。

默认 `atomic_all` 在任一可写任务失败或文件冲突时放弃整批合并。`skip_conflicting` 跳过失败任务及所有涉及冲突的任务，其余改动一起写入。跳过任务的批次返回非成功状态，请查看每项的 `merge.applied`。两种策略都在结束前清理临时工作树和私有分支。

也可单独调用 `TaskWorktree.mergeBack()`，调用方仍需在 `finally` 中执行 `rollback()` 清理工作树。只支持普通文件，拒绝符号链接、父目录 HEAD 变化及目标上的本地改动。`rejectDirtyTargets: false` 也不会覆盖本地改动。合并用完整二进制补丁执行 Git 预检，再按工作树原始字节写入并逐个读回。写入或校验失败时按逆序恢复，不暂存也不提交。若外部进程同时改写了文件，恢复会报告冲突，避免覆盖新的内容。

## 推理与用量

主任务的 `GET /api/v2/sessions/:id/runs` 返回 `usage.reasoningSteps`，保留旧版 `usage.reasoningDecision` 摘要。自动档依据提示、已执行步数、失败与重验信号和剩余预算选择已声明支持的等级。

子任务的 Token 上限取角色上限和模型任务上限中的较小值。每次请求同时受上下文窗口和单次输出上限约束。用量包含输入、缓存命中、输出和总 Token，缓存命中计入输入。
