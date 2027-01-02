# O-Agent 技能和插件复盘

## 本轮修复与验证

离线审计从基线 10/25 到原项 25/25。另加资源内容、跨目录读取、字节保真、过期审批、保存冲突和请求预算等 11 项，合计 36/36。隔离实例的内核和已挂载模块均为 56 个工具，集合相同。CI 在构建后运行严格检查。

- P0 使用 YAML 解析元数据，损坏的头部只允许手动选取。创建技能独占写入，更新需提交当前正文的 SHA-256，保留旧文件快照。验收会参考模型选择的证据工具、执行状态和变更顺序。补证提示仍是一次性提醒，不能证明一次成功读取的内容在语义上就满足了需求。
- P1 复用现有工作区、全局技能库和已挂载插件。显式引用可多选。自动选择只读索引，选中后直接提供可用的技能工具。模型按相对路径读资料或暂存完整目录，脚本仍通过现有命令通道。二进制资源提供大小和原始字节，不保证模型能理解任意文件格式。历史工具消息保留关联 ID，旧版技能正文不再重放。插件预设通过 run_preset 绑定版本、命令和工作目录，工作区同名预设优先。
- P2 从内核实际挂载范围读取工具目录。客户端扩展工具随 UI 插件宿主挂载。工具发现和模型请求共用范围过滤。
- 收尾阶段将临时指导附到当前请求，保留工具结果的消息角色。对多步会话，触及最后一次模型请求时收起工具并提示报告未验收项。这个措施不增加预算，也不能保证处理模型断连或服务端拒绝。

## 真实模型复测

使用 QQ DeepSeek Flash 和临时服务实例，经真实会话 API、工具注册、命令执行与回读。使用合成输入，三个技能同时可选。没有指定技能名。题目要求参考配套资料和脚本、回读产物，给出离线限制和 Python 解释器。测试环境预先放行指定脚本，拒绝无关命令和自由写入。没有测试默认人工审批，也没有证明完全不提示验收时的行为。

| 公开样本 | 独立核对 | 最近成功轮次 | 请求数 | 总 Token |
|---|---|---:|---:|---:|
| [OpenAI Jupyter Notebook](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/jupyter-notebook) | 教程模板、标题、nbformat 和单元格数量 | 3 | 6 | 35539 |
| [OpenAI ChatGPT Apps](https://github.com/openai/skills/tree/49f948faa9258a0c61caceaf225e179651397431/skills/.curated/chatgpt-apps) | 解析两份 JSON，核对 Node 服务和 HTML 模板的工具名 | 3 | 7 | 85571 |
| [Anthropic Skill Creator](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/skill-creator) | 静态 HTML 内嵌合成输出 rain-5482 | 4 | 14 | 221854 |

[逐轮数据和最后两轮工具记录](./results.json)。首轮两个产物通过但预算耗尽，静态评审页因编码和测试环境限制未生成。第二轮允许 Python UTF-8 参数、隔离 CAS 并明确仅交付骨架，笔记本未读参考文档。第三轮直接提供选中技能的工具并隐藏全局路径。评审页由模型在初选未命中后自行发现，产物合格但重复查找耗尽预算。第四轮仅复测评审页，启用最后一次请求收尾。数据来自迭代调试，各轮条件不同，不能当作稳定成功率。历史 loaded 字段以路由与成功的正文读取记录交叉核对，修正早期检测器未识别引号和工具 JSON 转义的情况。

未执行 notebook 单元格，未安装项目依赖、启动服务或做浏览器视觉测试。暂存文件保留在工作区 .o-artifacts/skills 下，单次资源总量限制 32 MiB，最多 512 个文件。未实现自动依赖安装、跨设备技能同步或暂存文件自动回收。

### 复现

在仓库根目录完成构建。离线检查无需模型。真实复测需 PowerShell 7、Python 3.13、Node、已配置的本机 QQ 渠道，使用按量付费 API。下载器会核对固定提交的文件，运行器再次核对整个目录和三个脚本的摘要。

```powershell
node benchmarks/skill-audit/check.mjs --strict
pwsh -File benchmarks/skill-audit/fetch.ps1
node benchmarks/skill-audit/live.mjs --qq
```

## 修复前的审计范围

审计使用 2027-01-02 本地工作树的构建产物。桌面运行版本为 `2.0.0-local.31efd31.mydtvmvb`。独立实例的 25 个针对性检查有 10 个通过，15 个未满足，归并为下表前 9 类。第 10 类来自另一次工具集合比对。未满足项同时包含现有缺陷和建议补齐的能力，不能推断所有插件的故障率。

桌面只读抽查得到 36 个注册模块，31 个已挂载，2 个插件包均未声明技能。全局技能目录和默认工作区根目录下各找到一份 SKILL.md，均没有 scripts、references、assets 子目录。未扫描外部项目。复合技能、插件包技能和写入测试均使用临时样本。桌面工具接口共 56 条，含其他来源，不能拿这个数字直接减插件目录。独立实例没有用户自定义插件，内核 55 个工具，已挂载模块声明 49 个不同工具名。

## 证据和建议

| 优先级 | 类别 | 可复现现象 | 代码位置与回归目标 |
|---|---|---|---|
| P0 | 验收证据 | 只读浏览器验收只调用 glob_files 就未收到补证据提醒。没有给任务配置显式 browserCheck。 | [verification-loop](../../packages/runtime/src/pipeline/verification-loop.ts#L61) 将证据关联到目标、操作及当前版本。缺浏览器证据应明确未验证。不要把检查缺失等同于页面失败。 |
| P0 | 同名覆盖 | save_skill 连续保存两次，同名内容被第二次覆盖，未指定替换。这里直接调用保存函数，未测试审批界面。 | [bootstrap-tools](../../apps/server/src/bootstrap-tools.ts#L420) 首次创建用独占写入。更新检查旧摘要、保留快照并回读，参考 [已有发布逻辑](../../apps/server/src/plugins/trace-crystallizer.ts#L400)。 |
| P0 | 元数据 | BOM 导致手动技能未识别禁止自动触发标记。带行尾注释的引号字符串解析错误。CRLF 和常用折行通过。 | [workspace-context](../../apps/server/src/workspace-context.ts#L23) 支持 BOM，使用受限 YAML 数据解析和字段校验。元数据损坏时退出自动候选。 |
| P1 | 显式选择 | 输入框生成 @skill:name，单选、多选均没有自动注入正文。开头 /name 通过。 | [输入框](../../apps/web/src/components/workbench/MinimalComposer.tsx#L312) 与 [提示构建](../../apps/server/src/agent-runner-prompt.ts#L266) 共用明确引用。只解析用户主动选择，保留手动技能的限制。 |
| P1 | 配套资源 | load_skill 只有 name 参数。样例技能同时有 Python、Markdown、二进制样本，返回值没有资源目录或读取句柄。普通文件工具可能单独读取工作区文件。 | [meta-tools](../../apps/server/src/plugins/meta-tools.ts#L744) 返回技能版本及资源索引，按需读取并复用现有文件、预览和执行链。 |
| P1 | 发现和执行范围 | 只读任务里 tool_search 返回 save_skill 已激活，但下一次模型请求过滤掉了它；external 仍暴露本地 glob_files；临时关闭 bootstrap 后仍提示 load_skill。前两项是范围一致性检查，没有证明越权写入。 | [工具发现](../../packages/runtime/src/pipeline/prompt-assembler.ts#L222) 和 [技能目录](../../apps/server/src/workspace-context.ts#L145) 使用同一运行租约和权限过滤。外部优先属于建议，不能当作安全隔离。 |
| P1 | 旧正文回流 | 通过工具读取第一版，更新文件后新会话能读新版，但原会话无关下一问仍含旧版工具结果。 | [历史恢复](../../apps/server/src/agent-runner-prompt.ts#L227) 保留审计原文，给新请求标明旧版本失效或用带摘要的引用。不要直接删除工具消息破坏协议。 |
| P1 | 插件技能接入 | 包内两个目录的 SKILL.md 在详情里都叫 SKILL。另一个 packonly.md 挂载后不在会话目录，/packonly 也没有给模型正文。 | [包解析](../../apps/server/src/plugin-bundle-archive.ts#L146) 与 [会话发现](../../apps/server/src/workspace-context.ts#L119) 共用元数据解析。身份包含来源、插件、版本和相对路径。 |
| P1 | 插件预设 | 插件管理器列出已挂载预设，工作区预设列表没有。list_presets 当前明确只承诺工作区预设，这是产品衔接缺口。没有执行脚本。 | [预设](../../apps/server/src/plugins/trace-crystallizer.ts#L143) 选择、审批和执行使用同一版本，不要把安装视为同意运行。 |
| P2 | 工具目录 | 独立实例和桌面均漏列 manage_client_extension、find_project、load_skill、lsp_workspace_symbols、lsp_hover、save_memory。没有发现列出但未注册的名字。 | [插件中心](../../apps/server/src/plugin-center.ts#L528) 当前依赖手填清单。[插件页](../../apps/web/src/components/ecosystem/BuiltinModules.tsx#L25) 用它做计数和搜索。应从注册归属生成并在挂载、禁用、升级后比对。 |

另有多端限制。[远端会话接口](../../apps/server/src/routes/workspace.ts#L146) 直接返回空技能目录，提示组装也跳过本地技能发现。未运行跨设备试验，不计入上述数量。推荐先同步清单和摘要，按需向执行端取指定版本的资源，执行环境与权限留在目标设备。

## 建议的验收顺序

1. 先修复手动限制、覆盖保护和证据关联。把正常使用、无关工具、缺少观测、旧版本及恢复操作都纳入对照。
2. 让同一个技能从输入框、显式指令、智能选择和工具调用获得同一来源与版本。普通问答只拿必要目录，禁用、更新后重新解析，遇到歧义先保留来源。
3. 用带资源的样例做闭环。按 [Agent Skills 规范](https://agentskills.io/specification) 的分层加载思路，先给名称和说明，选中后给操作说明，明确需要时再读取 references、scripts、assets。文本按段返回，图片和 PDF 交给已有视觉或文档能力，模板保留原始字节，对暂不支持的格式返回类型和限制。脚本按运行环境、输入、输出、依赖和副作用匹配已有执行器，记录版本与结果。安装、选择和预览均不得自动执行。
4. 插件升级使用临时实例验证旧版、新版、禁用和回滚。比较模型实际请求、工具结果和最终产物。目录显示和 HTTP 200 只作为中间观测。

## 复现

在仓库根目录构建后运行。使用临时服务和 MockModelClient，读取实际模型请求信封，不调用付费模型，不访问用户工作区，不运行样例脚本。资源寻址是接口检查，验收提醒是模拟工具调用测试，未做真实浏览器验收或二进制渲染。第二次使用严格模式，两次 JSON 完全一致。

```sh
npm run build
node benchmarks/skill-audit/check.mjs
node benchmarks/skill-audit/check.mjs --strict
```

默认输出诊断 JSON。严格模式遇到未满足项或目录差异时返回 1。[旧基线](./baseline.json)记录了修复前的失败项。
