# 执行证据与人工复核

每次工具派发前，Runtime 将调用 ID、计划步骤、租约 Epoch、能力修订、当前消息携带的知识来源与未知执行结果写入 tool_invocations。返回后用同一 ID 更新执行结果。旧记录没有 evidence_json 时不补造版本信息。命令的读取范围仍按未知处理。

## 复核流程

不可逆调用派发后结果未知时，当前批次停止，运行以 needs_reconciliation 结束。重启恢复同样检查未结束的不可逆调用。会话的聊天、租约申请、自动唤醒和步骤恢复被拦截。通过 GET /api/v2/sessions/:id 查看 pendingEffects，核实外部系统后在会话底部填写依据。

POST /api/v2/sessions/:id/effects/:invocation/resolve 接受 outcome 和 note。confirmed_success 会阻止本会话再次派发同名同参数调用，confirmed_failure 允许重试。复核保留原始运行状态，最后一项核实后会话进入 interrupted，由用户决定是否继续。复核接口不会直接执行工具。修改参数或跨会话调用仍需外部系统提供业务幂等保障。

## 恢复预览

POST /api/v2/sessions/:id/recovery/preview 接受 kind、id。step 和 artifact 根据 ID 查找。capability、note、wiki 和 immunity 还须提供 digest。返回 invalidatedIds 和 blockedInvocationIds。预览不修改工作区，存在不可逆调用时步骤重写和回滚会拒绝执行。资源级预览要求命中有计划步骤归属的记录。

文件依赖使用保留日志的提交顺序。显式产物消费通过 read_file 返回的内容摘要和路径匹配本会话已有的落盘工具输出。自然语言引用、命令内部读取和未通过 Runtime 派发的外部操作没有精确消费记录。知识记录表示进入模型请求，不推断模型是否采用。

## 后续开发

- M3 在恢复预览上增加成本估计和可替换策略，保留独立安全门禁。
- M4 分支提交与撤销的崩溃恢复协议。
- M5 生产 Wiki 迁移、可信回放和工具发布后的实测效用治理。
- M6 真实模型配对实验与不可变代际管理。
