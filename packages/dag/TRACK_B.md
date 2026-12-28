# Track B 集成说明

基线为 v2/harness 的 24e9a47。这里列出收口时共享文件需要接入的接口。当前工作树没有更改 app.ts、store.ts、agent-runner.ts、bootstrap-tools.ts、根锁文件或旧服务端用例。

## 本地快照和传输

- 服务启动时配置 O_AGENT_CAS_DIR 指向应用数据目录下的持久目录。该目录应由运行账户独占，位于工作区之外，备份时与 SQLite 一起保留。默认位置由 workspaceCAS() 选择。文件系统需支持硬链接。
- captureWorkspaceSnapshot(root) 返回本机 cas: 引用、manifest、captureStatus 和 skipped。只将 complete 记录为可恢复检查点。excluded 指约定排除的构建目录等，链接和读取异常导致 partial。校验范围为受管文件的路径和字节，未覆盖空目录和 ACL。
- 跨机导出必须调用 captureWorkspaceSnapshot(root, true)，检查 complete 后再组包。远端导入仅接受便携 Base64 条目，拒绝 cas: 引用。现有 app.ts 和实验 sync 入口仍用默认参数，同机测试无法验证跨机传输。旧版无完整性元数据的快照无法证明历史捕获范围。
- 整体撤回调用 restoreWorkspaceSnapshot(root, snapshot, treeHash, recordedPostimage)。第四个参数来自完成时持久化的清单，不能用现场重新扫描的结果代替。冲突应向用户返回 HTTP 409。没有该清单时仅允许空目标或内容一致的目标。

## 工具执行与局部恢复

- 在 HarnessStore 初始化时用同一 DatabaseSync 和 workspaceCAS() 构造 WorkspaceStore。给每次操作分配跨重试稳定的 invocation ID，显式传 sessionId、stepId。通过 WorkspaceStore.invoke(lease, stepId, tool, args, ctx) 记录真实工具轨迹。未完成的意图标为 uncertain，需核对后调用 finish，禁止重放。
- 用 WorkspaceStore.rewrite(sessionId, operationId, root, steps, targetId, instruction) 替代旧重写路由的上游快照恢复。成功后持久化 updatedSteps 并使用 rewritePrompt。运行期间禁止另一个入口绕开工作区写锁。进程中途退出需核对工作区、日志及计划，当前未实现跨文件系统和数据库的原子提交。
- 文件工具可观察读写。终端、外部插件等未能归因的文件改动需要核对，不能宣称已证明最小闭包。两个重要测试入口是 apps/server/tests/harness-workspace-security.test.ts 和 packages/dag/tests/cas.test.ts。
- policyAuthorizer({profile, source, workspaceDir, rules, ask}) 作为 ctx.authorize 传给内核。source 为 agent、cron 或 subagent。对远端代理和元工具也在执行前检查 evaluateToolApproval 返回的 decision。deny 直接终止，ask 只能在交互入口取得批准。避免在两个层次重复弹窗。传 ctx.onOutput(stream, text) 接收终端输出，terminalIsolation(config) 提供隔离能力信息。Windows host 不提供 OS 沙箱。
- ToolWorkshopManager 的第五个参数传服务端 SecretVault。通过 setSecret(id,name,value) 为已声明且绑定当前源码与权限的工具授予密钥。不要复用模型密钥。晋级前由可信调用方 setAssertions(id,cases)，或将 assertions 传给 promoteTool。每例包含 input 和 expected，至少两个不同输入。旧工具没有可信样本时应要求补充。
- 在主循环和子代理循环中先处理 finishReason 为 length，再判断 toolCalls 为空。转入未完成状态或按预算续行。原生 Gemini 对话明确报错。根锁文件在集成时同步 kernel 对 ajv 和 sandbox 对 kernel 的依赖。

## 旧用例迁移

module3-long-horizon 和 server-e2e 需要显式区分已记录的 Agent 改动与用户外部改动。用户改动应断言冲突和原文件保持不变。module4-tool-workshop 和 stageD-self-bootstrapping 需要补齐可信测试样本，后者还应检查 L3 调用独立审批。不得为兼容旧断言跳过保护。
