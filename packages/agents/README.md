# 子代理服务与模型调度

`core:subagent` 挂载后，`agents.runner` 同时支持主循环的函数调用和 `SubagentOrchestratorService`。HTTP 接口沿用服务端的会话认证。

## 角色

- `GET /api/v2/agents/roles` 返回 `{ roles }`。POST 同一路径创建角色。单个角色支持 GET、PUT、PATCH、DELETE，路径末尾追加角色 ID。内置角色可以修改，不能删除。
- 角色的 `maxTokens` 是单次子任务累计输入和输出预算。模型的 `maxTokens` 仍表示单次请求的输出上限。任务只允许下调角色的 `maxTokens`、`maxSteps` 和 `timeoutMs`，各任务独立计量。
- `researcher` 和 `reviewer` 默认只读，8 步、90 秒、48,000 Token。`implementer` 和 `tester` 默认可写，32 步、600 秒、180,000 Token。
- 通过 `providerId`、`modelId`、`defaultEffort` 绑定模型。未指定时，内置角色在同一供应商的已启用模型中优先选取可识别的轻量模型用于调研、旗舰模型用于其他任务。未匹配时沿用主模型。

## 派发与审阅

向 `POST /api/v2/sessions/:id/subagents` 提交单项任务或最多 8 项的批次。主模型也可以用相同参数调用 `spawn_subagent`。

```json
{
  "async": true,
  "tasks": [
    { "role": "implementer", "task": "实现解析器，补充边界测试", "maxSteps": 20 },
    { "role": "reviewer", "task": "检查当前版本的输入约束" }
  ]
}
```

同步调用返回任务记录，异步调用返回 taskId 并经 session_inbox 唤醒。GET 同一路径返回 `{ tasks }`，含执行状态、用量、推理决策、验证命令退出码和输出摘要。只有 `status === "completed"` 表示成功。预算耗尽映射到协议的 `failed`，错误包含 `budget_exhausted`。

可写任务要求会话绑定本节点上的 Git 仓库根目录，并且有已提交的 HEAD。每次执行都创建新工作树，未提交的主目录改动不参与。文件操作沿用会话策略，命令逐次请求审批，可在会话详情的 `pendingApprovals` 查看。工作树隔离 Git 文件改动，命令的系统隔离取决于现有终端插件配置。主机模式下应检查命令是否访问工作树之外的资源。

失败或取消时清理任务工作树和私有分支。成功时保留未提交改动，由主代理依据 `worktreePath`、`diff.baseSha`、`diff.files` 与 `diff.patch` 审阅。补丁最多返回 64,000 个字符，截断时 `diff.truncated` 为 true。需在工作树中查看二进制文件和完整改动。不会自动提交或合并。

## 推理与价格

主任务的 `GET /api/v2/sessions/:id/runs` 返回 `usage.reasoningSteps`，保留旧版 `usage.reasoningDecision` 摘要。自动档依据提示、已执行步数、失败与重验信号和剩余预算选择已声明支持的等级。

`GET /api/v2/providers/prices` 查看参考价格。服务启动、每 24 小时和 `POST /api/v2/providers/prices/refresh` 时重新加载。可通过服务端环境变量 `HARNESS_PRICES_FILE` 指定本地 JSON 文件，格式如下。

```json
{ "openai/gpt-5-mini": { "input": 0.25, "cached": 0.025, "output": 2 } }
```

单位为每百万文本 Token 的美元价格，DeepSeek 使用峰时价格。文件中的条目覆盖内置表，模型上显式设置的 rates 优先。无效文件保留上一次有效价格。参考值不含存储、工具或缓存写入附加费，未配置价格的模型不估算费用。
