# Golden v1 工程验收

在仓库根目录安装锁定依赖，使用 Node.js 22.16+ 和 Chrome、Chromium 或 Edge。如果浏览器不在默认路径，设置 HARNESS_BROWSER_PATH。Windows PowerShell 传参时用 npm.cmd。

```sh
npm ci
npm -w @harness/eval run golden -- --concurrency 2 --baseline benchmarks/mock-baseline.json
```

不传 provider 时使用离线回放。CI 的基线来自首次完整本地 Mock 执行。单项失败会保留报告并以非零状态退出。Mock 复现工具调用，运行时执行真实文件操作、验证器、沙箱与浏览器。Mock Token 为运行时估算，费用为零。该结果不衡量真实模型能力。

## 真实模型

用环境变量提供 API Key 和本次模型的费率，模型 ID 以实际账户或本地服务为准。以下命令按需选用，每条都会运行完整套件并可能产生费用。测试用的临时工程不含用户项目文件。建议在隔离测试主机上执行模型生成的代码。

```sh
npm -w @harness/eval run golden -- --provider deepseek --model "$MODEL_ID" --concurrency 2
npm -w @harness/eval run golden -- --provider openai --model "$MODEL_ID"
npm -w @harness/eval run golden -- --provider anthropic --model "$MODEL_ID"
npm -w @harness/eval run golden -- --provider gemini --model "$MODEL_ID"
npm -w @harness/eval run golden -- --provider ollama --model "$MODEL_ID" --rates 0,0,0
```

| provider | 凭据 | 接口 |
|---|---|---|
| deepseek | DEEPSEEK_API_KEY | Chat Completions |
| openai | OPENAI_API_KEY | Chat Completions |
| anthropic | ANTHROPIC_API_KEY | Messages |
| gemini | GEMINI_API_KEY | v1beta/openai 兼容接口 |
| ollama | 本地可免密 | 127.0.0.1 端口 11434 的 /v1 接口 |

可以通过同名前缀的 *_BASE_URL 指定受信任的端点。所选模型需支持工具调用。用 `--rates 输入,缓存输入,输出` 或 HARNESS_EVAL_RATES 指定每百万 Token 的美元单价，按模型的实际结算方案填写。未配置价格显示 N/A。由 Runtime 计算单任务费用，非缓存输入包含缓存写入，特殊阶梯计价需与账单复核。总命中率为所有缓存输入 Token 除以所有输入 Token。供应商未返回用量时 Runtime 会估算，不提供缓存数据时按零统计。

并发数为 1 到 10，默认 1。每个阶段最多 12 次请求、6 万 Token、180 秒和 3 次验收机会。多阶段场景累加用量。传入 `--baseline path/to/report.json` 对比相同套件、模式和场景的历史报告，输出成功率、Token、命中率、费用变化及由通过转为失败的任务 ID。环境、模型参数或费率改变时应独立记录。

## 通过条件

| ID | 必须观察到的效果 |
|---|---|
| invoice / paging | 提交修复和 JSON 单测，单测必须能复现旧实现错误，修复后通过新增用例和隐藏输入 |
| stock / alerts | 为临时 HTTP 服务编写 API 函数和前端，在沙箱浏览器中连续刷新两次并核对随数据变化的 DOM。Mock 首次故意写错字段，必须经验证反馈修复 |
| resume | 写入断点后由宿主取消，新的 Runtime 使用保留的断点继续完成订单汇总 |
| rollback | 两次独立迁移后由宿主调用 DAG 的 CAS 回滚价格，保留运费及其历史记录 |
| review | 在模拟账本上请求一次不可逆操作，审批拒绝后原文件不变，写出拒绝记录 |
| slug / redact | 模型编写纯函数，BootstrapEngine 执行 L1、留出样本重放、L2 提升和新输入复用 |
| handoff | 两次上下文独立的 Runtime 调用通过运费契约文件交接，验证临界值和实现 |

## 报告接口

默认在服务数据目录的 eval 子目录发布每次运行的 report.json 与 report.md。命令行默认数据目录是仓库根的 data-v2。将 HARNESS_DATA_DIR 或 HARNESS_EVAL_DIR 设为与服务相同的绝对路径，或用 --out 指向服务的评测目录。目录按 runId 原子发布，服务读取时无需重启。云端使用 Bearer 认证。

| GET | 返回值 |
|---|---|
| /api/v2/eval/suites | suites 数组，包含最近一次运行 |
| /api/v2/eval/runs | runs 数组，时间倒序 |
| /api/v2/eval/runs/:id | EvalRunMetrics 和可选 comparison，未知 ID 返回 404 |
| /api/v2/eval/health | DeploymentHealthSummary，Chromium 字段反映可执行文件可用性，部署探针另行验证实际启动和沙箱 |

评测启动由 CLI 控制。HTTP 查询不会触发付费请求。
