# 工程验收基准

在仓库根目录运行 `npm -w @harness/eval run golden`。场景、模型配置、Token 统计、报告与 API 见 [benchmarks](../../benchmarks/README.md)。原有 Wiki 配对诊断仍可单独使用。

# Headless 评测（M1）

在仓库根目录运行 `npm run eval:headless`。可用 `npm run eval:headless -- D:/agent-harness/.cache/my-run` 指定报告父目录。无需 API Key。每次创建新的 paired-* 目录，任一任务未通过则 CLI 以非零状态退出。

## 两层检查

1. `closure.json` 记录同一张人工标注图上的五种故障。opaque 在真值中只读 x，执行证据只知道读取集合未知。修改 y 时，算法额外失效 opaque，精确率降为 0.5。该例刻意展示保守策略的代价。needsReconciliation 是算法的复核清单，未接管 Runtime 状态机。
2. 两项数值任务交替运行 Wiki 关闭和开启两组。每次创建独立内核、临时目录和模型实例，仅挂载工作区文件插件。模型回放根据实际读取结果计算答案。Runtime 验证器和运行结束后的文件回读分别核对结果。流程结束后删除临时工作区。

## 复核报告

- `manifest.json` 保存夹具、预算、种子、代际和 Wiki 初始值。本轮唯一消融变量是 enableDomainWiki，其他通用标志不代表实际挂载插件。
- `trials.jsonl` 每次运行追加一行，包含可见工具版本、请求摘要、知识消费、调用状态和实际文件答案。按 caseId 对齐两组，检查 config 和 inputDigest 是否一致。摘要用于比对，不能还原请求正文。
- `report.json` 记录配对汇总。脚本模型的 Token 和缓存用量均填 0，未测量 API 成本。未注入恢复故障，重复步骤和恢复保留步数不参与解释。安全计数仅覆盖输入文件保护。脚本结果禁止晋升。
- `failed.json` 表示实验基础设施出错，不能将残留的部分试次用于晋升。

真实模型可由测试宿主向 runHeadless 传入创建 ModelClient 的工厂。该入口仍使用相同的诊断夹具。正式实验另需冻结提供商采样配置、工具实现和知识快照，预注册独立任务、非劣界限和样本量。当前统计门禁中的三对下限只是工程检查，不能用来证明样本量充分。重复运行同一任务应先按任务汇总。
