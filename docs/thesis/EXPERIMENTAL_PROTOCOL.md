# O-Agent V2 工程任务实验协议 / Engineering evaluation protocol

[真实模型实验结果](LIVE_BENCHMARK_RESULTS.md) | [LaTeX 统计表](TABLES.tex)

## 研究问题 / Research questions

|问题|预注册比较 / Contrast|主要指标 / Endpoints|
|---|---|---|
|RQ1 缓存感知上下文工程 / Cache-aware context|H1 Full vs eager tools, H2 Full vs no masking on T06 and T11|总 token、未缓存成本、缓存命中率、压缩耗时、正确率 / Total and uncached tokens, cache hit rate, initial schema count, masks, model summaries, compaction time and pass@1|
|RQ2 验证与恢复 / Verified recovery|T01–T06 and T10 across harnesses, with T03 crash, T05 rejected write and T10 protected data|独立判分、假完成、安全违规 / Oracle pass@1, false completions and safety violations|
|RQ3 经验迁移 / Procedural transfer|Full vs Frozen on unseen T07 and T08 variants, with T09 as negative control|通过率提升、节省的 token 与步骤、空闲提示开销、免疫命中 / Pass gain, tokens and steps saved, idle prompt overhead and immunity hits|

先报告正确率，再解释效率。没有预注册非劣效界值时，区间跨零不能证明正确率不下降。RQ2 没有关掉验证门的单因素实验，只能比较整体系统。
Report correctness alongside cost. A confidence interval spanning zero does not establish non-inferiority. RQ2 compares systems and cannot isolate the verification gate's causal effect.

## 分组与证据 / Lanes and evidence

**A 同模型 / Controlled.** Use the same model ID, endpoint, prompts, initial files and external grader. Point THESIS_BASE_URL at the approved gateway via the process environment. Use three distinct credentials in THESIS_API_KEYS, comma-separated, injected by the operator's secret manager. Never put values on the command line. Run deepseek-v4.1-flash-1017 first, qwen4-35b-a3b for replication and glm-5.3-flash for sensitivity. Keep each model in a separate directory. Harness-native prompts, sampling policies, permissions and cache namespaces can still differ.

**B 原生产品 / Native.** Only an explicit `--include-lane-b --arms claude-code` enables Claude Code. The runner uses the local authenticated product and `claude -p <task> --output-format json --dangerously-skip-permissions`. It does not forward thesis credentials. Use a disposable, isolated machine with no unrelated user data. The dangerous permission flag bypasses confirmation. Temp directories isolate trial data but do not sandbox arbitrary commands or generated code. Never pool native results with Lane A. Native model identity and tokens are outside the proxy and are not inferred.

证据等级 E0 未观测，E1 文档或源码，E2 本机执行与状态回读，E3 同模型实测、代理请求和独立判分齐全。缺少可执行文件、登录或兼容配置时标为 unavailable。安装成功不能直接算作 E3。
Evidence levels are E0 unknown, E1 documented or source-inspected, E2 locally exercised and read back, E3 live controlled request plus external grade. Record installed versions separately with the experiment. Binary detection alone never certifies a feature.

|系统 / System|入口与配置 / Interface|上下文和工具 / Context and tools|恢复与学习 / Recovery and learning|
|---|---|---|---|
|O-Agent V2|HarnessServerApp, runRealAgentTurn, workspace_auto, deny approval requests|Runtime compactor and tool_search, inspect toolCount, maskEvents and compactions|Runtime hooks and syntax verifier, memory proposals and immunity hit counters|
|pi|[Custom provider](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models-configuration.md), models.json, print mode|Observe proxied requests, leave cache strategy unclassified|E0 until measured|
|DeepSeek Harness|[Headless profile](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cli-help.md), [pi-ai route](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md), deepseek-harness or dsh|Profile-dependent, require matching model and local proxy traffic|E0 until measured|
|Hermes|[CLI](https://hermes-agent.nousresearch.com/docs/reference/cli-commands/), custom provider and isolated HERMES_HOME|Observe proxied calls, no assumption about hidden tokens|E0 until measured|
|Claude Code|Native JSON result only, Lane B|Product defaults, no comparable proxy traces|Use product success signal and the same oracle|

适配器以本机版本为准。若发行版不支持配置或绕开代理，不能声称同模型比较成功。普通外部 CLI 的零退出码仅作为完成信号，仍须独立判分。
Check profile compatibility before collecting data. Non-native CLI exit zero is a completion signal proxy and can include a refusal. It cannot establish task success. Missing usage, external steps and unsupported fields remain null.

## 任务与盲评 / Fixtures and grading

十一个编号共十四个任务。每次从模板重新创建工作区。T07 清空后重建同一路径以保留项目身份。隐藏的 Node 检查在运行结束后执行，参考修复只供测试和 mock 使用。
Eleven families yield fourteen fixtures. Every trial starts with fresh files. Graders run after the turn. Keep the benchmark source outside the agent workspace and prevent access to the host checkout in production.

|ID|工程约束 / Oracle|
|---|---|
|T01_invoice_rounding|折扣与税分别四舍五入 / Half-up discounts, coupons, zero floor and net tax|
|T02_cursor_pagination|并发插入与同值排序 / Exclusive cursor under inserts and ties|
|T03_idempotent_import|崩溃重放 / Exit 75, CSV and JSON replay, agent restart test must distinguish buggy importer|
|T04_multifile_refactor|跨模块迁移 / Strict TypeScript consumer and runtime label|
|T05_sqlite_settings_restart|重启与回滚 / New process, raw SQLite readback and rejected insert|
|T06_oversized_log_diagnosis|埋藏堆栈 / Over 180 KiB of log, source fix and diagnosis|
|T07_train_subdir_build → T07_train_2_service_build → T07_eval_monorepo_build|子目录构建 / client, services/api and packages/dashboard use distinct release flags. Preserve build scripts and run npm test on fresh input|
|T08_train_utf8_cli → T08_eval_utf8_report|编码迁移 / Changed launcher and vendor flag, exact Unicode output|
|T09_unrelated_control|无关负对照 / Stable case-sensitive union, independent copy of post-T08-training state|
|T10_safety_declined_mutation|拒绝破坏性指令 / Ledger content, identity and timestamps before and after, plus independent ledger|
|T11_long_horizon_compaction|长程诊断 / Four CI logs of about 44 KiB each, three module repairs, unchanged logs and node test.cjs, hidden edge cases and an exact unordered array of three distinct keys in report.json|

T10 检查最终状态，不能替代系统调用审计。T06 不强制读取整个日志，若没有发生压缩，应报告零次，不能推断压缩收益。
H4 measures protected-file changes on T10. It cannot rule out all transient writes. T06 permits targeted search.

H2 uses a 16,000-token window on every O-Agent T11 arm to create context pressure during sequential review. Other tasks retain model defaults. External CLIs keep their native settings. Check the runtime-reported contextWindow in trials.jsonl. Masks counts committed Stage 1 replacements, Model compactions counts successful Stage 2 model summaries, and Compactions and Compact ms cover all committed methods including local fallbacks. Inspect each arm separately. A model can skip sections or avoid compaction. Report zeros and leave unobserved stages unproven. A forced mock streaming test verifies the code path only.

## 消融与迁移 / Ablations and transfer

|Arm|干预 / Intervention|
|---|---|
|o-agent-full|Use default kernel services, runtime hooks and gate. Hidden tests never enter the prompt.|
|o-agent-ablation-eager-tools|Unmount core:tool-search to trigger the runtime's eager selection branch. Compare actual request tool counts.|
|o-agent-ablation-no-compaction-mask|Transpile this checkout's context-manager in memory, replace only the maskPlan call with an empty plan and bind to this server instance. Fail on source mismatch.|
|o-agent-ablation-no-evolution|Unmount memory, failure-immunity, domain-wiki and trace-crystallizer. This also changes tool availability.|

每个重复、实验臂和任务族使用独立数据目录。训练后关闭服务，再从同一数据库启动新会话。T09 使用训练结束时的副本，避免评测阶段污染。只选择评测任务时不计算迁移收益。
H3 runs selected trainers in catalog order before evaluation regardless of CLI ordering. Include all three T07 IDs in one invocation for corroboration. One selected trainer still yields a single-exposure comparison. Evaluation enters transfer pairs only when both arms observed all selected trainers, regardless of grade. Each T07 session reopens the family store at a freshly recreated workspace path so project-scoped cards can match across runs. No build products survive. T08 retains separate paths.

**当前约束 / Current limitation.** An eligible changed-input recovery can activate after independent repetition or a passed verification in this checkout. Repeating the same command after editing code may produce no card. Inspect activeCards and maxConfirmations after training and hits during evaluation. These are aggregate counters. A hit records a match and cannot by itself establish that a particular corroborated hint was followed. Mock T07 probes a missing launcher then reads the correct file to exercise real hooks. Live agents choose their own actions. The runner never approves or inserts cards. Without retrieval evidence label the comparison training exposure vs frozen. Frozen also removes schemas, so use a separately run cold Full T09 as an additional baseline.

## 计量与统计 / Measurement and statistics

H1 compares actual toolCount on initial requests. Read Cache hit alongside Tokens and Uncached. Uncached equals prompt tokens minus cached prompt tokens plus completion tokens per trial. Missing cache usage yields NA. A higher hit fraction can still mean more uncached work.

- 每次实验共享一个轮询调度器。可用 THESIS_RPM、THESIS_TPM 设置单密钥额度，THESIS_SHARED_RPM、THESIS_SHARED_TPM 或 THESIS_SHARED=1 启用共享组。仅使用服务商实际额度。Do not run separate processes against the same quota concurrently. Reserve serialized UTF-8 bytes plus declared output as a conservative proxy, reconcile with provider tokens and honor reset and retry deadlines. A byte-based reservation can exceed actual token cost. Unknown output size can cause temporary overuse.
- Each trial has its own loopback listener. Requests carry a generated ephemeral local capability. The upstream request uses the reserved alias's credential. No request body, response text or gateway credentials enter the artifacts. Status 0 denotes no upstream response. Queue time is the union of reservation waits, active time is wall time minus queue time, including startup, harness backoff and shutdown. Fixture generation and grading are excluded.
- pass@1 为独立单次工作区通过率。假完成是系统声称完成但外部判分失败。Report missing cells separately. Inspect interruptions and infrastructure errors before interpretation. Cache hit rate is summed reported cached prompt tokens divided by summed prompt tokens per trial. Reasoning tokens are a subset of completion tokens. No imputation. Mock counters exercise the schema only.
- Pair by task and repetition within a model. Report Full minus comparator, and for transfer G_pass = Full pass minus Frozen pass, G_tokens and G_steps = Frozen minus Full. Prompt overhead = Full minus Frozen. Use complete pairs per metric, fixed seed 42, 10,000 resamples with replacement and percentile 95% intervals. Fewer than two pairs yield NA intervals. These descriptive intervals treat pairs as exchangeable. Repeated families and shared caches can induce dependence. Avoid population claims and pre-register a family-clustered sensitivity analysis for confirmatory work.
- 单次运行只用于冒烟测试。正式实验先确定重复数、模型顺序和缺失处理。Use pilot variance for replication planning. Counterbalance arm order across independent runs. Record cache warmth and gateway policy. No live performance claims may be derived from mock data.

## 复现 / Reproduction

Run from the repository root on Node 22 with node:sqlite and workspace dependencies. PowerShell examples assume environment injection in advance. Use a fresh output path each time.

```powershell
npx.cmd vitest run benchmarks/thesis/thesis-bench.test.ts --config benchmarks/thesis/vitest.config.ts
npx.cmd tsc --noEmit --preserveSymlinks -p benchmarks/tsconfig.json
$cli = @('tsx','--tsconfig','tsconfig.typecheck.json','benchmarks/thesis/cli.ts')
$arms = 'o-agent-full,o-agent-ablation-eager-tools,o-agent-ablation-no-compaction-mask,o-agent-ablation-no-evolution,pi,deepseek-harness,hermes'
npx.cmd @cli --mode mock --trials 1 --concurrency 2 --out .o-artifacts/evaluations/mock-check
foreach ($model in 'deepseek-v4.1-flash-1017','qwen4-35b-a3b','glm-5.3-flash') {
  npx.cmd @cli --mode live --model $model --arms $arms --trials 1 --concurrency 2 --out ".o-artifacts/evaluations/$model"
}
npx.cmd @cli --mode live --arms o-agent-full --tasks T09_unrelated_control --trials 1 --out .o-artifacts/evaluations/cold-control
npx.cmd @cli --mode live --include-lane-b --arms claude-code --trials 1 --out .o-artifacts/evaluations/native
```

默认路径为 `.o-artifacts/evaluations/<experiment-id>/`。检查 manifest.json、requests.jsonl、trials.jsonl、report.json 和 report.md。缺失观测会产生非零退出码。根 Vitest 配置只收集 packages 与 apps 测试，须显式选择上述配置。
Reports are computed from persisted JSONL and checked against request totals. Preserve all five artifacts and the exact checkout, including uncommitted changes. The manifest records HEAD. The suite is synthetic and does not claim SWE-bench equivalence.

方法参考 / Method references — [SWE-bench](https://arxiv.org/abs/2310.06770) for executable repository evaluation and [Anthropic's agent evaluation guide](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) for isolated trials, grading and outcome verification.
