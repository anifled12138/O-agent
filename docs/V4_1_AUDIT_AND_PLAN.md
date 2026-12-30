# O-Agent V4.1 全仓分模块审计、问题-解决方案与并行重构方案

> 审计基准：`v2/harness` @ `v4.0-production-ready` (`17449ff`)  
> 审计方式：4 路并行只读代码审查（全仓逐行核验，零空想、零臆造限制）  
> 核心目标：彻底清零拍脑袋硬限制与可恢复强杀，落地基于论文与一线生产 Agent（Claude Code / OpenAI Codex / Manus / Factory.ai / JetBrains NeurIPS 2025）的三阶段 KV-Cache 友好压缩与续写机制，修复安全逃逸、缓存失效、权限冲突、LSP/终端/检索缺陷及前端竞态。

---

## 一、核心设计铁律（写入 `AGENTS.md` 永久执行）

1. **禁止拍脑袋硬限制（No Invented Limits）**：除 OS/安全/协议语法硬约束外，禁止写死人为数值上限（不得把 `400` 改成 `2000` 或把 `1024` 改成 `4096` 糊弄）。不确定时采用无上限、跟随模型真实能力、流式分页、或全量落盘 `.o-artifacts/` 路径引用。
2. **可恢复边界禁止强杀（Never Kill Runs on Recoverable Boundaries）**：`finishReason === 'length'`、上下文超窗 HTTP 400/413、流中网络抖动、工具报错、验证未通过、交互模式重复尝试等，一律走续写 / 反应式压缩重试 / 证据回灌 / 提示引导，停止权归用户。
3. **反空想设计铁律（Literature & Production Reference First）**：核心机制必须对齐公开论文与成熟一线 Agent 实践（Claude Code / Codex / Manus / Factory.ai / JetBrains Research）。
4. **KV Cache 优先原则（Append-Only First）**：禁止在常规步进期间改写 `system` 前缀、工具声明或历史消息前缀；动态记忆、Wiki、任务状态必须追加到消息尾部；压缩采用前缀共享分叉与滞回防抖机制。

---

## 二、分模块问题与解决方案总表（全部逐行核验）

### 模块 1：`packages/provider` & `packages/protocol`（模型策略、KV 缓存与容错）

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| P-01 | `packages/provider/src/policy.ts:107-109`<br>`adapters/anthropic.ts:173` | 未填 `maxTokens` 时强压 `Math.min(8192, contextWindow/4)`（本地中转压成 `2048`）；Anthropic 兜底写死 `4096` | 删除默认 `maxTokens` 压顶：OpenAI/Compatible/DeepSeek/Gemini/Ollama 未显式配置时不传 `max_tokens`；仅 Anthropic 语法必填时取真实 `limits.output` |
| P-02 | `packages/provider/src/policy.ts:68-70, 43-56`<br>`adapters/types.ts:32-72` | `localhost` 一律判成 `8192` 窗口；`catalog()` 漏掉 `o1/o3/o4` 与 Claude 3.7/4.x 输出上限；`inferModelDefaults()` 与 `policy.ts` 冲突重复 | 删除 `localhost=8192` 歧视和重复的 `inferModelDefaults()`；补全 `catalog()`；未知窗口不瞎猜小值，结合 `/v1/models`、Ollama `/api/show` 与服务端真实 `prompt_tokens` / 超窗反应式兜底 |
| P-03 | `packages/provider/src/policy.ts:134, 142, 165-169` | 老式 `budget` 模式思考预算写死 `1024/4096/8192`，且 `Math.min(budget, max - 1)` 会把正文挤成仅剩 **1 token** 必触发 `length` | 现代 `adaptive/level/effort` 零整数预算；老式 `budget` 模式按模型真实 `limits.output` 比例计算并保证正文留足余量，绝不饿死输出 |
| P-04 | `packages/provider/src/adapters/anthropic.ts:157-178, 107-159` | Anthropic 历史消息缺失 `cache_control` 断点（多轮历史 **0% KV 缓存命中**）；相邻 `user` 消息未合并导致 HTTP 400 | 在最后稳定历史轮次放置滚动 `cache_control: { type: 'ephemeral' }`（遵守 4 断点限制）；序列化前自动合并连续 `user` 内容块 |
| P-05 | `packages/provider/src/adapters/openai-chat.ts:129-140`<br>`adapters/openai-responses.ts:97-108` | 未透传 `prompt_cache_key`，多轮/多副本丢失前缀缓存亲和性 | `CompletionRequest` 新增可选 `promptCacheKey`，由 Runtime 传入稳定会话前缀键，在 OpenAI Chat 与 Responses 透传 `prompt_cache_key` |
| P-06 | `packages/provider/src/native.ts:39-53, 8-37, 114, 152` | Ollama 从未传 `options.num_ctx`（服务端静默按 2K/4K 截断 System Prompt）；Gemini 未合并相邻 `user`、`parts: []` 报 400、`MALFORMED_FUNCTION_CALL` 强抛 | Ollama 透传真实 `options.num_ctx`；Gemini 合并相邻 `user` 并防御空 `parts`；`MALFORMED_FUNCTION_CALL` 映射为可恢复响应 |
| P-07 | `packages/provider/src/adapters/openai-responses.ts:70-87, 155-158`<br>`adapters/anthropic.ts:41, 61, 209` | Responses 遇 `response.incomplete` (`max_output_tokens`) 直接抛异常崩溃且丢弃已生成内容；Anthropic/Responses 工具 JSON 解析失败直接抛 `SyntaxError`；Anthropic 混淆 `model_context_window_exceeded` 与 `max_tokens` | `max_output_tokens` 返回部分内容 + `finishReason: 'length'`；全适配器统一用 `parseJsonArgs()` 返回 `{ _parseError, _raw }` 让模型自纠；区分 `context_overflow` 与 `length` |
| P-08 | `packages/provider/src/adapters/retry-policy.ts:10-37, 59-63`<br>`openai-chat.ts:156, 178-199` | `Retry-After` 被截断到 `15s`、首包超时 `120s` 杀死深思考模型、仅 3 次重试、缺少 `UND_ERR_BODY_TIMEOUT`/递归 `cause` 检查、无结构化超窗错误解析、缺失 `finish_reason` 误判 `stop` | 尊重服务端 `Retry-After`（受取消信号约束）、取消 `120s` 思考首包杀手、完善 `cause` 链检测、在 `ProviderHttpError` 上解析 `isContextOverflow / isRateLimit / retryAfterMs`；要求显式 `finish_reason` |
| P-09 | `packages/provider/src/policy.ts:122-128`<br>`local-discovery.ts:243`<br>`capability-probe.ts:17, 39`<br>`vault.ts:44-46` | `openai-compatible` 代理转发 `gpt-5/o3` 仍发 `max_tokens`+`temperature`；Ollama 探测硬截前 4 个模型；能力探测 `maxTokens: 32/256` 导致思考模型假阴性；`vault.ts` 读写 `.master.key` 失败静默降级为公开硬编码密钥 | 兼容层自动识别或反应式适配参数；探测按需/分批覆盖全部模型；能力探测关闭思考或去掉 32/256 限制；`vault.ts` 持久化失败显式报错不静默降级公开密钥 |
| P-10 | `packages/protocol/src/runtime.ts:41-74`<br>`events.ts:85-106`<br>`api/agents.ts:26-27`<br>`wiki.ts:85-86` | `RunBudget` 必填 `maxConsecutiveFailures/maxNoProgressSteps`；`model_output_limit/context_limit` 归类为终态预算耗尽；`ModelUsage` 缺 `cacheCreationPromptTokens/reasoningTokens`；`ToolCallRequest/TurnRecord` 缺 `providerMetadata` | 全部预算字段改为可选；将模型单次输出/上下文边界与用户预算耗尽解耦；补充 `ModelUsage` 与 `providerMetadata`；子代理 `maxSteps/timeoutMs` 改为可选 |

---

### 模块 2：`packages/runtime`（三阶段 KV-Cache 友好压缩、无缝续写与零强杀循环）

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| R-01 | `packages/runtime/src/context-manager.ts:31-57, 245-340`<br>`pipeline/compaction-bridge.ts:7-85`<br>`runner.ts:122, 134-141` | 1. 仅靠字符粗估，忽略真实 `usage.promptTokens`<br>2. 每步检查无防抖，尾部大工具输出导致**每步必压缩**抖动循环<br>3. 另起新 `system` 摘要请求导致摘要本身 **0% KV 缓存命中**<br>4. 输入硬切 `24,000` 字符、输出硬锁 `700 tokens` / `450 字`、回填锁 `400` 字符且有负 `slice` Bug<br>5. 压缩跑在工具 schema/hook 装配之前，且未持久化压缩锚点<br>6. 设了任何 token 预算即强切 `localOnly` | **落地四步闭环三阶段压缩架构**：<br>1. **真实基线校准**：以服务端 `usage.promptTokens` + 新增增量（含工具 schema）为准，叠加 HTTP 400 超窗反应式捕获+压缩+重试<br>2. **Step 1 内存试算（Dry-Run）批量观测折叠**：保护尾部最近消息不拆断工具对，试算将旧大工具输出替换为含 `.o-artifacts/` 路径的可恢复存根；若释放充分则仅执行 Step 1（0 LLM 摘要、只建 1 次缓存）；若释放不足则**不动原历史**直接进 Step 2（防双重缓存失效）<br>3. **Step 2 前缀共享分叉摘要（Prefix-Sharing Fork）**：原封不动复用主会话 `system + tools + messages`（吃满 ~95% KV Cache 读命中），末尾追加 `TEXT-ONLY` 结构化指令（`<analysis>` 复盘 + `<summary>` 9 节，含用户原话清单；删除 `700/450字/24K` 截断）<br>4. **Step 3 无截断现场回填 + 持久化锚点 + 防抖熔断**：统一单份无字符上限 `recoveryBlock`，持久化压缩锚点，无新历史增长禁止次步复压 |
| R-02 | `packages/runtime/src/runner.ts:143, 154-161, 188-197`<br>`provider/src/budget.ts:8-22` | `finishReason === 'length'` 直接 `budget_exhausted` 强杀；`requestBudget` 预判 `remaining < 1` 直接强杀；流中断无重试 | 纯文本 `length` 自动无缝续写直到完整/无新进展/用户停止；工具调用 `length` 注入同轮恢复提示让模型拆小重试；`requestBudget` 空间不足先触发压缩而非强杀；流中断丢弃未提交输出后退避重试 |
| R-03 | `packages/runtime/src/state-machine.ts:76-90`<br>`pipeline/batch-review.ts:42-78`<br>`pipeline/verification-loop.ts:26, 87-90, 113-117` | 交互模式仍保留 `identicalBatches >= 3`、`maxNoProgressSteps: 10`、`maxConsecutiveFailures: 20`、`maxVerificationAttempts: 2`、`pluginContinuations > 2` 强杀；失败输出内存截成 900 字导致内存与 DB 前缀分叉 | **交互模式彻底清零所有自动强杀计数器**（仅注入提示与失败证据，停止权归用户；仅在显式配置预算时生效）；验证失败按进展回灌不设 2 次死刑；大失败日志统一落盘 `.o-artifacts/` 保证内存与 DB 字节一致 |
| R-04 | `packages/runtime/src/pipeline/prompt-assembler.ts:20-21, 56-81, 107, 152, 224-226`<br>`pipeline/tool-dispatcher.ts:103-105, 130, 207-220` | `MAX_CORE_TOOLS = 12` / `MAX_SCHEMA_TOKENS = 2000` 丢弃核心工具；历史加载硬截 `200` 条；`toolInlineChars` 混比 token 与字符；`confirmedEffect` 未捕获崩溃导致孤立 `toolCalls`；探索性非零命令（如 `grep` 退出码 1）永久污染最终验收 | 删除 `12`/`2000`/`200` 硬截；核心工具全量按 `exposure: 'core'` 暴露且保持 `tools` 前缀稳定；修正 token/char 换算；`confirmedEffect` 走结构化 `denied` 工具返回；区分探索命令与显式验证命令 |
| R-05 | `packages/runtime/src/pipeline/run-lifecycle.ts:17-21`<br>`pipeline/stream-consumer.ts:58-62`<br>`dag-run.ts:206, 239, 250-271`<br>`failure-verifier.ts:33, 39, 176-196` | 租约心跳失败静默吞掉导致双写脑裂；未设 `maxTotalTokens` 时跳过 usage 估算回退；`dag-run` 把 `{ action: 'continue' }` 判 `failed`、异常漏发 `run_finished`、残留旧 `budgetExhaustionReason`；`failure-verifier` 锁死 180s / 1 MiB `maxBuffer` | 心跳失联立刻中止运行；无条件补齐估算 usage（标记来源）；修复 `dag-run` 终态事件与 hook 分支；`failure-verifier` 改流式捕获、取消 180s/1 MiB 截断并补全超窗/瞬态错误识别 |

---

### 模块 3：`packages/kernel`、`packages/sandbox` & `packages/code-intel`（工具基座、沙箱安全与代码智能）

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| K-01 | `packages/kernel/src/plugins/terminal.ts:34-40, 80-123, 182, 231-240, 264-371, 392-462` | 1. **`run_command` 落盘的 `.o-artifacts/*.txt` 是单行转义 JSON**，导致 `read_file` 与 `grep_search` 完全无法检索<br>2. `execFile` 4 MiB `maxBuffer` 直接杀构建进程且漏孤儿子进程<br>3. 后台进程 32 KiB 静默丢弃旧日志、8 进程上限、跨会话泄漏<br>4. 600s 超时天花板；Windows PowerShell 未设 UTF-8 乱码；Linux 无 `SIGKILL` 升级且写死 `/bin/bash` | 全面改用 `spawn` + 进程组树清理（Linux `SIGTERM`->`SIGKILL` + `/bin/sh` 回退，Windows UTF-8 编码 + `taskkill /t /f` 兜底）；`run_command` 与后台进程流式写多行纯文本日志到 `.o-artifacts/`；彻底删除 4 MiB 杀进程、600s 超时上限、32 KiB 丢日志与 8 进程硬限；修正工具描述 |
| K-02 | `packages/kernel/src/plugins/workspace-fs.ts:9, 107, 129-156, 196-267, 356-360`<br>`shared.ts:5-41` | `read_file`/`write_file`/`edit_file` >10 MiB 拒绝；`read_file` `startLine > lines.length` 返回倒置范围且缺二进制守卫/UTF-8 摘要错配；`list_files` 深度 8/1000 截断；`replaceWorkspaceFile` 用 `fs.link` 在部分卷失败且有 `ENOENT` 窗口；`versions` Map 泄漏 | `read_file` 按行流式读取（大日志随便读）+ 统一原始字节摘要与二进制检测 + 范围校验；`list_files` 去深度/数量硬顶（inode 防环 + 超大溢写）；`replaceWorkspaceFile` 改原子 `rename` + Windows 瞬态重试 |
| K-03 | `packages/kernel/src/plugins/workspace-search.ts:29-37, 83-113, 145-210` | `grep_search` 静默停在 800 文件、跳过 >1 MiB 文件（直接打断 `.o-artifacts/` 检索！）、深度 12、150 匹配均无 `truncated` 标记；每行只切前 260 字符隐藏长行命中；`glob_files` 同样静默截断；`allowOutsideWorkspace` 目录根计算 Bug | 流式按行检索（支持 >1 MiB 文件与 `.o-artifacts/`）；删除 800 文件/深度 12/150 匹配硬顶（inode 防环 + 超大结果走 `artifactOutput` + 显式 `truncated`）；按匹配偏移居中切片；修正 `displayRoot` 与错误上报 |
| K-04 | `packages/kernel/src/plugins/web-fetch.ts:20-37, 79-131, 217-385`<br>`web-search.ts:32-347`<br>`microkernel.ts:368-370` | `web-fetch` 仅连 `records[0].address`（双栈缺 IPv6 出口必挂）、禁 gzip + 2 MiB 拒收、40k 后静默丢弃不溢写、`mode=auto` 吞错并忽略 `AbortSignal`、忽略字符集；`web-search` Exa/Tavily 暗锁 10 条、DeepSeek 静默切 128 字符、缺流式缓冲和 `redirect: 'error'`；`microkernel` 吞掉恢复插件异常 | 遍历全部校验后公网 IP 容错连接；支持 gzip + 放开限制 + 全量 `artifactOutput` 溢写 + 字符集解码 + 检查 `signal.aborted`；修复 `web-search` 契约一致与流式读取；`microkernel` 记录失败态与错误事件 |
| K-05 | **【高危安全】** `packages/sandbox/src/runner.ts:75-96, 219-286`<br>`auditor.ts:46-49, 144-216`<br>`broker.ts:67-151` | 1. **L1/L3 沙箱逃逸**：向 `vm.createContext` 注入宿主 `Object/Array/input/broker`，`let c='con'+'structor'; Object[c]` 绕过审计拿到宿主 `require`/`process`<br>2. 密钥预塞进 `workerData.allowedSecrets`<br>3. `broker.ts` `httpsFetch` 512 KiB 静默截断且劈断 UTF-8、Windows 盘符根路径 Bug、4 MiB 硬限 | 切断宿主原型链（在 VM 内反序列化 `inputJson`、使用零原型隔离桥并冻结原型，同时补齐 `auditor` 动态属性/`let` 别名/反射 API 拦截）；删除 `workerData.allowedSecrets` 改用已有异步 RPC `secret.get` 按需鉴权；修复 `broker.ts` 流式 `TextDecoder` / Windows 盘符判定 / `Ajv` 统一校验 |
| K-06 | `packages/code-intel/src/lsp.ts:24-181`<br>`rpc.ts:24-136`<br>`git.ts:15-216`<br>`patch.ts:12-119`<br>`sources.ts`/`repo-map.ts`/`outline.ts`/`structured.ts` | 1. LSP 每次请求冷启动且 **9.5s 强杀**、遇到工作区符号链接（pnpm/npm workspaces）直接炸毁整次查询、`didOpen`/`publishDiagnostics` 竞态、泄漏 `tsserver` 子进程、漏搜 `node_modules/.bin`、静默截 4 文件/200 诊断<br>2. `patch.ts` 拒绝空上下文行 `""`、`git diff` mode/rename 头和 0 字节文件创建/删除<br>3. `git.ts` 16 MiB 杀进程、2 MB 静默截断、CRLF 与 unborn repo Bug<br>4. `repo-map` 叠加 500 目录 / 200 文件 / 512KB / 40 符号 / 180 字截断且无参数；Rust `r"..."` 原始字符串正则 Bug | 改造为按 `(workspaceRoot, lang)` 池化复用的常驻 LSP 会话（空闲回收、树级杀进程、解析符号链接、先绑诊断再 `didOpen`、搜 `node_modules/.bin`、大结果走 `artifactOutput`）；修全 `patch.ts` unified diff 解析与取消硬限；`git.ts` 改 `spawn` 流式 + CRLF/unborn 修复；`repo_map` 支持参数与溢写；修 Rust `r(#*)"` |

---

### 模块 4：`packages/agents`、`packages/dag`、`packages/wiki` & 记忆存储

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| A-01 | `packages/agents/src/roles.ts:5-88`<br>`runner.ts:119-193`<br>`fanout.ts:59-110`<br>`worktree.ts:15, 56, 89` | 子代理 `finishReason === 'length'` 强抛、`toolCalls > 16` 强抛、默认 `48K/180K` token 与 `24/80` 步硬锁、`batch > 8` / `prompt > 32K`、`patch.slice(0, 64000)`、`12K` 静默截工具结果；超时错记为 `failed`；`failedChecks` 精确命令字符串误杀；Windows `realpath` 大小写 Bug；静态均分预算 | 删除 `16` / `8` / `32K` / `64K` / 默认 `48K` 硬上限（预算仅在用户配置时生效）；接续 `length` 输出与复用 `spillToolOutputIfNeeded`；超时/预算耗尽记 `budget_exhausted`；修复 `failedChecks`、Windows `realpath`、`aroundToolExecution`、动态预算池与元数据路由 |
| A-02 | `packages/dag/src/engine.ts:68, 240-321, 276-278, 407-469`<br>`cas.ts:124-141`<br>`recovery.ts:123-128` | `length` 强抛且忽略返回的 `toolCalls`；仅 4 个工具名可并行只读；200 步强停错记 `failed`；`findNearestParentCheckpoint` 跨分支误选兄弟节点；`cas.ts` 10 万条整表清空且单个锁文件污染全局 `'partial'` | 处理 `length` 与工具调用；按 `effectClass === 'read_only'` 并行；只沿前驱祖先查找检查点；`cas.ts` LRU 驱逐 + Windows `EBUSY` 重试；安全路径与 `RegExp` 校验 |
| A-03 | `packages/wiki/src/fts.ts:15, 33-43`<br>`memory-input.ts:12, 22, 32`<br>`engine.ts:188-214, 285`<br>`apps/server/src/store-memory*.ts`<br>`plugins/{memory,domain-wiki,failure-immunity}.ts` | 1. **`redactMemory` 误脱敏技术词**（`token budget` -> `token [redacted]`）<br>2. **`wiki/engine.ts` 单标签重叠覆盖 SOP**（所有任务都有 `read_file` 导致反复互相覆盖同一条 SOP）<br>3. **`fts.ts` 35% 覆盖率断崖 + 64 词截断 + 查询不拆子词**，`store-memory-hybrid.ts` 在向量融合前用 `<0.35` 过滤杀掉语义召回<br>4. `store-memory.list()` 读路径写库；`domain-wiki` 每轮重建全库且静默丢弃 >3000 字符笔记；`failure-immunity` 恢复检测失效 | 修正脱敏正则（仅匹配键值赋值/高熵凭据）；SOP 匹配排除通用基础工具并按语义/标题指纹；移除 `<0.35` 硬断崖与 64 词截断，词法与向量并行 RRF 融合；`list()` 改纯只读；`domain-wiki` 缓存索引且全量收录；修复 `failure-immunity` 真正记录修复动作 |

---

### 模块 5：`apps/server`（控制面、权限、插件去重与路由）

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| S-01 | `apps/server/src/agent-runner-prompt.ts:55-76, 149-206, 256-261`<br>`agent-runner.ts:146-148, 226-263, 299-307` | **KV Cache 杀手**：每轮把动态 `wiki.lookup(userContent)`、`TaskState` 和可变 `extensionBlocks` 拼进 `system`（message 0）导致每轮 100% 缓存失效；`240` 条历史硬截断；二轮后历史图片丢弃视觉模型描述；`canRunToolWithoutApproval` 与 `approvalGate` 逻辑分叉 | `system` 前缀严格会话级静态化，动态 Wiki / `TaskState` / 可变扩展块改为当前轮尾部注入；按压缩锚点游标全量加载历史；持久化附件视觉描述；抽取单一 `evaluateSessionToolCall` |
| S-02 | `apps/server/src/approval.ts:56-60, 144-214`<br>`plugins/extensions/track3-agents.ts:29-66`<br>`plugins/acceptance-contract.ts:36` | 1. 子代理 `web_search/web_fetch` 即使在 `full_auto` 下也被**无条件拒绝**<br>2. `worktreeChecks` 8 条硬编码白名单在 `full_auto` 前插 `ask`，导致可写子代理跑 `vitest/pytest` 卡死审批<br>3. `policyAuthorizer` 抢先硬拒工作区外只读<br>4. `vaultReference` 子串误伤普通文件名<br>5. `apply_patch` 与 `git_revert_file` 绕过验收契约禁写路径 | 修复子代理只读网络查询权限；`full_auto` 优先于合成 `reviewCommand`；放开工作区外只读审批流；`vaultReference` 改按解析后真实路径判定；验收契约覆盖全部写文件工具 |
| S-03 | **【高危安全 & 泄漏】** `apps/server/src/plugins/async-tasks.ts:40-70, 327-371, 537-617`<br>`plugins/dag-runtime.ts:10-12, 188-191`<br>`plugins/worker-codex-cli.ts:119-194` | `async-tasks` 裸透传 `process.env` 泄露 `HARNESS_AUTH_TOKEN` 与 API 密钥、`liveHandles` 永久内存泄漏、POSIX 孤儿进程组、`WriteStream` 未监听 `error`、`MAX_CONSECUTIVE_AUTO_WAKEUPS=8` 截断；`dag-runtime` 3 个可写节点并发写同一目录且有负 `maxWallClockMs`；`worker-codex-cli` 审批漏发 SSE 且 32KB 劈断 UTF-8 | `async-tasks` 改用 `buildSanitizedEnv()`、完成即清理 `liveHandles`、POSIX `detached + -pid` 杀树、监听流错误、取消 8 次自动唤醒硬断；`dag-runtime` 串行化或 worktree 隔离可写节点；修 `worker-codex-cli` 审批与 UTF-8 |
| S-04 | `apps/server/src/plugins/meta-tools.ts:103-267`<br>`plugins/context-compactor.ts:13-96`<br>`plugins/vision-model.ts:64-91`<br>`plugins/browser.ts:17-523` | `meta-tools` 残留重复的 8 步旧子代理实现（且 90s 超时）；`context-compactor` 重复实现 400 字 `rehydrate`；`vision-model` 写死 `maxTokens: 1024` + 非 `stop` 抛错 + 每轮 4 图上限；`browser.ts` 锁死 2000 字符输入、4000 字符静默截断、60 元素截断，且对每个网络请求全量 `await response.body()` | 删除旧 8 步子代理全部收拢到 `packages/agents`；去重 `rehydrate` 并清零 400 字截断；删除 `vision-model` 的 `1024`/非 `stop` 强抛/4 图硬限；删除 `browser.ts` 的 2000 字符输入限制与无界 `response.body()`，页面文本超长走 `.o-artifacts/` |
| S-05 | `apps/server/src/routes/{sessions-crud,sessions-chat,sessions-history,sessions-snapshots,providers,workspace,evolution,system,mcp,nodes,ops,ui-plugins,a2a}.ts`<br>`plugin-bundle.ts` & `tool-manager.ts` | `sessions-crud` 锁死 `compressAt 50-90`；`providers` 拉取模型忽略 `limits.native`；`sessions-snapshots /rewind` 无并发锁；`sessions-history` 300 条 / 30 轮无分页；`workspace` 深度 4/200 文件截断；`system` catch-all 对缺失 `/assets/*.js` 和未知 `/api/v2/*` 返回 `200 text/html`；`ops` `${tool}` 未 HTML 转义；`nodes` 无超时；`mcp/ui-plugins` 吞错；`tool-manager` 回滚漏恢复 `verified:` 标记且 4000B 截断回放 | 逐项修复：放开 `compressAt` 与真实 `limits.native`；`/rewind` 加 `withIdleSession` 与分支守卫；补全分页与按需目录浏览；SPA fallback 排除 `/api/*` 与 `/assets/*` 返回真实 404；转义 HTML、加 `AbortSignal.timeout`、暴露脱敏错误、修复 `rollbackTool` 验证标记与移除 4000B/64 断言硬限 |

---

### 模块 6：`apps/web` & `apps/desktop`（前端工作台与桌面端安全）

| 编号 | 精确位置 | 现存问题 | 根因解决方案 |
|---|---|---|---|
| W-01 | **【高危安全】** `apps/desktop/main.cjs:178-193, 215-261`<br>`apps/desktop/update.cjs:49-82` | 1. `onBeforeSendHeaders` 给所有 `127.0.0.1:${port}/*` 注入 `Authorization: Bearer <token>`，包括沙箱插件 iframe (`/plugin-ui/:ticket/*`)！<br>2. `render-process-gone` 只打日志留下白屏死窗<br>3. `stopManagedBackend()` 异步强杀未等待 SQLite WAL 落盘<br>4. `update.cjs` 大写 SHA-256 校验失败 & 安装器抢跑退出守卫 | 仅对主窗口 `mainFrame` 且 `/api/v2/*` 注入 Bearer Token，严禁注入 `/plugin-ui/*`；添加渲染进程崩溃自动重载与防循环兜底；`will-navigate` 包 `try/catch`；异步优雅停服再退出；统一 SHA-256 大小写不敏感与先停服再启安装器 |
| W-02 | `apps/web/src/components/settings/{ModelRowEditor,ProviderDetailPane,AutomationsPane,SubstratePluginPane,ToolDetailPane}.tsx`<br>`workbench/{MinimalComposer,ChatStage}.tsx` | 1. `ModelRowEditor`/`ProviderDetailPane` 无法留空 `maxTokens`，保存/拉取模型强行写入 `8192`；`compressAt` 锁死 `50-90`；旧目录 `limits.native` 阻止保存真实窗口<br>2. `MinimalComposer` 滑块锁死 `50-90` 且拖动每帧发 PATCH<br>3. `ChatStage` 硬锁 `activeMessageCount > 4` 禁手动压缩；“继续恢复”未传 `taskMode: 'continue'`；缺压缩/续写内联标记<br>4. `AutomationsPane` 把 `budget_exhausted`/`interrupted` 画成绿色成功勾；`SubstratePluginPane` 报错不回滚 | 允许 `maxTokens`/`compressAt` 留空（沿用原生上限/系统默认）；`limits.native` 仅作提示不阻断保存；滑块范围对齐新协议并松手提交；`canCompact` 由后端返回；恢复按钮透传 `taskMode: 'continue'`；渲染阶段压缩/续写内联条；修复绿勾误导与错误回滚 |
| W-03 | `apps/web/src/state/{sessionTurns,sessionStream,sessionActions,useGlobalData,useWorkbenchUI}.ts`<br>`CommandPalette.tsx` / `TrajectoryTimeline.tsx` / `SettingsPage.tsx` / `RightDrawer.tsx` | 1. **首条消息自中止竞态**：新会话发第一条消息触发 `useEffect([activeSessionId])` 立刻 `abort()` 自己的 SSE 流<br>2. `handleRewriteStep` `finally` 无守卫清掉其他会话流状态<br>3. `useGlobalData` 启动双倍拉取 9 个全局接口<br>4. `useWorkbenchUI` StrictMode 嵌套 `setState`<br>5. `CommandPalette` 先 `.slice(0, 12)` 再搜索导致旧会话搜不到；`TrajectoryTimeline` 锁 `limit=500`；卸载活跃插件面板白屏；列表 `.slice()` 无展开全部 | 用 `skipResetForSessionRef` 修复首条消息自中止竞态；加 `abortRef` 守卫；用 `useRef` 消除双倍启动拉取；合并抽屉状态消除嵌套 `setState`；先过滤再展示；事件流分页；插件卸载自动回退默认页；关键列表（验收检查/产物/日志）加“显示全部” |
| W-04 | `apps/web/src/components/workbench/ConversationRail.tsx`（新增）<br>`apps/web/src/components/workbench/ChatStage.tsx` | 长对话缺乏快速定位用户 query 的全局导航预览条 | 新增悬浮 **对话时间轴预览条（Conversation Minimap Rail）**：① 近期用户 query 一条一个圆点（当前视口高亮、悬停浮卡预览时间与首行内容、点击平滑滚动定位并短高亮）；② 较久远的用户消息按“压缩锚点 / 自然时间间隔（>30 分钟）/ 均衡分段（每段约 10–16 轮）”自动聚合为竖向胶囊段，悬停胶囊展开完整时段卡片（段标题、起止时间、轮次数、段内全部 `HH:mm + query` 列表），点击任意条直达对应消息；纯前端无额外 LLM 开销 |

---

## 三、执行规划与零冲突并行拆解矩阵

### Phase 0（契约冻结与铁律落盘 — Antigravity 在 `v2/harness` 先行完成并提交）
1. 将本方案落盘至 `docs/V4_1_AUDIT_AND_PLAN.md`。
2. 更新 `AGENTS.md`，写入 4 条永久工程铁律及 V4.1 6 轨并行文件所有权矩阵。
3. 冻结 `packages/protocol/src/{runtime.ts,events.ts,api/agents.ts,wiki.ts}` 的共享类型契约并跑通 `npm run typecheck`，在 `v2/harness` 提交基线 Commit，供全部 Codex Worktree 同源分叉。

### Phase 1（6 轨完全无重叠并行开发）

| Track | 执行者 | 分支与 Worktree | 独占可写路径（零交叉） | 覆盖问题编号 |
|---|---|---|---|---|
| **Track A** | **Codex #1** (`gpt-6.3-astra high`) | `feat/v41-provider-kv` (`D:\o-agent-wt\v41-provider-kv`) | `packages/provider/**` | P-01 ~ P-09 |
| **Track B** | **Codex #2** (`gpt-6.3-astra high`) | `feat/v41-runtime-compact` (`D:\o-agent-wt\v41-runtime-compact`) | `packages/runtime/**` | R-01 ~ R-05 |
| **Track C** | **Codex #3** (`gpt-6.3-astra high`) | `feat/v41-kernel-sandbox-intel` (`D:\o-agent-wt\v41-kernel-sandbox-intel`) | `packages/kernel/**`, `packages/sandbox/**`, `packages/code-intel/**` | K-01 ~ K-06 |
| **Track D** | **Codex #4** (`gpt-6.3-astra high`) | `feat/v41-agents-dag-memory` (`D:\o-agent-wt\v41-agents-dag-memory`) | `packages/agents/**`, `packages/dag/**`, `packages/wiki/**`, `apps/server/src/store-memory*.ts`, `apps/server/src/plugins/{memory,domain-wiki,failure-immunity}.ts`, `apps/server/tests/v3-unified-memory.test.ts` | A-01 ~ A-03 |
| **Track E** | **Codex #5** (`gpt-6.3-astra high`) | `feat/v41-server-control-plane` (`D:\o-agent-wt\v41-server-control-plane`) | `apps/server/src/{agent-runner*,approval.ts,compaction.ts,plugin-bundle.ts,tool-manager.ts}`, `apps/server/src/plugins/{context-compactor,meta-tools,vision-model,vision-bridge,browser,async-tasks,dag-runtime,acceptance-contract,worker-codex-cli,workspace-attribution,trace-crystallizer,branch-staging}.ts`, `apps/server/src/plugins/extensions/**`, `apps/server/src/routes/**`, `apps/server/tests/**`（除 Track D 独占记忆测试） | S-01 ~ S-05 |
| **Track F** | **Antigravity** | `v2/harness`（前端+桌面独占） | `apps/web/**`, `apps/desktop/**` | W-01 ~ W-04 |

### Phase 2（集成、硬门禁验收与发布 — Antigravity 主导）
1. 逐轨严格 Review diff，按依赖顺序合并：`Track A -> Track B -> Track C -> Track D -> Track E` 合入 `v2/harness`（含 Track F）。
2. 全量验证门禁：`npm run typecheck` + `npm test` + `npm run build`（零错误、零跳过）。
3. 专项实机回归验收：
   - 模拟超长输出 `finishReason === 'length'` 验证无缝续写不强杀；
   - 模拟长工具对话验证 Stage 1 观测折叠与 Stage 2 前缀共享摘要不抖动、不重复压缩；
   - 验证 `run_command` 大输出落盘为多行文本且 `grep_search` 可直接命中；
   - 验证 `sandbox` 逃逸 PoC (`Object['con'+'structor']`) 被彻底拦截；
   - 验证 `full_auto` 下子代理 `web_search/web_fetch` 与 `vitest` 不再被误拦；
   - 验证 Desktop `/plugin-ui/` iframe 不再收到宿主 Bearer Token；
   - 浏览器子代理实机验收 Web UI（模型留空 `maxTokens`、滑块、新会话首条消息不中止）。
4. 推送 GitHub + 原子部署云端 `1.15.153.41` + 打包 Windows 桌面端 `O-Agent-Setup-x64.exe` 冒烟验证。
