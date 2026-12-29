# Track 2 集成说明

三个插件由服务端 Track 2 扩展注册。插件工厂与引擎一起从 @harness/code-intel 导出，复用内核的能力契约、Scope 和服务注册表。停用插件会撤销相应工具、服务与钩子。无需更改内核导出表。

## 代码修改与诊断

- apply_patch 的 patch 参数使用 unified diff，含 ---、+++ 以及 @@ 区块，增删文件用 /dev/null。仅处理 UTF-8 普通文件，禁止路径越界、符号链接、重命名和重复文件。最多 100 个文件，补丁不超过 2 MB，原文件单个不超过 4 MiB、合计不超过 32 MiB。
- 先检查所有文件。行号漂移时要求完整旧内容唯一匹配。发布时校验旧内容并逐个替换，结束后读回校验。执行失败逆序补偿。并发冲突会报告回滚不完整，保留外部修改。进程崩溃或断电不具备跨文件事务保证。
- 启用工作区归因后，运行时通过 onAccess 和 WorkspaceStore.trackFile 记录补丁与还原操作。写入、编辑和补丁成功时附带 lsp 结果。
- LSP 从运行节点 PATH 查找 typescript-language-server --stdio（TS/JS）、pyright-langserver --stdio（Python，未找到时尝试 pylsp）、gopls（Go）和 rust-analyzer（Rust）。按需启动，结束后关闭。只在可信开发环境使用这些本机程序。缺少服务时工具返回 available=false 及 reason。位置使用从 1 开始的行号和 UTF-16 列号。每批最多检查 4 个文件，最多返回每文件 200 个诊断或位置。LanguageService.diagnostics 保留数组接口，需检查可用性时使用 inspect。

## 按需发现与代码大纲

- 主运行用 tool_search 搜索 lsp 可激活诊断、定义、引用、悬停与工作区符号工具。后两项绑定主运行，远程工作区转发至执行节点，不加入旧版子代理的首轮工具列表。lsp_hover 接收 path、line、column，返回 text（Markdown 或纯文本）。服务可用但没有文档时 text 为空。
- lsp_workspace_symbols 接收 query 和可选 limit（1 到 200，默认 50）。从前 200 个源文件识别语言，同一组 TS/JS 仅启动一个服务。symbols 仅保留工作区内有位置的结果，含 name、LSP 数字 kind、可选 containerName、relPath、line、column。查看 unavailable 了解缺失或失败的服务，truncated 表示语言扫描或结果数量受限。
- 单独搜索 repo_map 或 ast 可获取离线大纲。最多遍历 500 个目录和 200 个源文件，跳过超过 512000 字节的文件。每文件最多 40 个符号，signature 最长 180 字符，方法通过 containerName 标明所属类型。超出扫描、文件或符号数量限制时 truncated 为 true。
- TS/JS 使用 TypeScript 编译器 AST。Python、Go 和 Rust 使用结构化声明扫描，复杂语法或宏可能遗漏。引用仅在已扫描文件中按相对模块路径、Python 包、Go 包目录和 Rust 模块估算，不执行完整的编译器模块解析。referencedByCount 是直接导入本文件的不同文件数。rank 在此基础上加上 n/(1+n)，其中 n 为直接导入者各自被引用次数之和。结果按 rank 降序排列，同分按路径排序。

## HTTP

所有路径都位于 /api/v2/sessions/:id/ 下。POST 使用 JSON。跨执行节点请求需转到工作区所在服务。Git 以工作区为仓库根目录，修改请求要求会话可写且无活动运行。

| 请求 | 数据 |
| --- | --- |
| GET git/status | GitStatusSummary |
| GET git/diff?path=... | diffs 数组，省略 path 时包含所有文件。对比 HEAD 和工作区，超限见 truncated |
| POST git/revert | relPath，还原受跟踪文件及暂存记录，拒绝删除未跟踪文件 |
| POST git/commit | message 和可选 paths。指定路径时仅提交这些文件。工作台未传路径时优先提交暂存区，无暂存时提交当前全部变更，含未跟踪文件。Agent 的 git_commit 省略路径时仅提交暂存区 |
| GET 或 POST git/branch | GET 列出本地分支，POST 用 name 从 HEAD 创建分支，不切换当前分支 |
| GET 或 POST worktrees | GET 返回 worktrees。POST 接受 label 和可选 baseRef，返回 worktree |
| GET worktrees/:treeId/diff | files 数组，包含从创建基线以来的已提交和未提交变更 |
| DELETE worktrees/:treeId | 默认拒绝脏工作树。force=true 将丢弃未提交的内容 |
| GET 或 POST lsp/diagnostics | path 或 POST 的 paths 数组。省略时抽取工作区源文件，查看 truncated 和 unavailable |
| GET 或 POST lsp/definition、lsp/references | path、line 和 column，返回 locations |
| GET lsp/repo-map | 最多 200 个文件，每文件最多 40 个符号 |

## Track 3

通过 kernel.getService<WorktreePoolService>('git.worktrees') 获取服务。create 接收 workspaceDir、label、可选 baseRef 与 ownerTaskId。将返回的 path 传给子任务和 diff、remove。list 传入原仓库根目录。工作树占用仓库同级目录，需要父目录可写。数据库先记录创建意图，重启后调用 list 核对 Git 注册和目录存在状态，回收已缺失的托管工作树。不会批量清除其他 Git 工作树。回收时保留已有新提交的分支。

## 验证

在根目录执行 npm test -- packages/code-intel。真实语言服务测试可按需启用，设置 TRACK2_REAL_LSP=1 使用 TypeScript，设置 TRACK2_PYRIGHT=1 使用 Pyright，确保对应可执行文件位于 PATH。
