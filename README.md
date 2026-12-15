# O-Agent Harness V2

**面向复杂长程任务的可自举、可持续演进、云边同构智能体运行时**

融合 **Pi Agent**（极简 4 工具微底座、低开销 Prompt、树状分支）与 **DeepSeek Harness / Cordis**（一切皆插件、时空可组合副作用自动回收、Append-Only 事件溯源与前缀缓存纪律）设计思想，全面重构为全栈 TypeScript Monorepo。

## 核心架构模块

- [`packages/protocol`](packages/protocol): 强类型事件树、三级能力契约、ReAct-DAG、四级副作用协议、Domain Wiki 与云边接管协议。
- [`packages/kernel`](packages/kernel): 时空可组合微内核（`Scope`/`Disposer` LIFO 自动副作用回收、`Epoch` 两阶段原子热挂载、`TurnLease` 并发排空与 O(1) 回滚）。
- [`packages/sandbox`](packages/sandbox): 静态代码安全审计、L1 纯函数 Worker/VM 沙箱、零信任 `HostResourceBroker`（路径防穿越、SSRF 防私网、Secret 精确隔离）。
- [`packages/bootstrap`](packages/bootstrap): `L1 Fragment -> L2 Capsule -> L3 Release` 三级能力渐进自举与 100% 证据/隐蔽样本回放等价门控。
- [`packages/dag`](packages/dag): 并行 ReAct-DAG 编排、节点级 CAS 检查点、四级副作用协议与最小失效闭包局部恢复引擎。
- [`packages/wiki`](packages/wiki): `Post-Task Reviewer` 经验脱水、环境指纹分级检索、分支版本管理与 `SOP-to-DAG` 快路径编译。
- [`packages/eval`](packages/eval): 不可变 `AgentGeneration` 谱系、配对 A/B 评测（95% Paired Bootstrap CI）与论文消融开关预设。
- [`packages/sync`](packages/sync): 云边同构上下文无损接管（Event-Tree Delta + Workspace CAS + 逐项外部副作用核查 + 便携能力自动热挂载）。
- [`apps/server`](apps/server): 单进程轻量控制面 + 云端同构 Runtime + WSS 节点中继 + SQLite (`node:sqlite`) + Web 静态托管。
- [`apps/local-daemon`](apps/local-daemon): 本地电脑同构守护进程，加密长连云端支持远程控制与一键移交云端接管。
- [`apps/web`](apps/web): 现代四视图工程工作台（React 19 + Vite + Tailwind v4 + React Flow 交互式 ReAct-DAG 画布）。

## 快速启动（本地开发）

```bash
npm install
npm test
npm run build

# 启动服务（默认 http://127.0.0.1:8787，自动托管构建好的前端）
npm --workspace @harness/server run start

# （可选）开发模式热更新前端
npm run dev:web

# （可选）挂载本地电脑 Daemon 到云端接受远程控制
HARNESS_CLOUD_WS=ws://1.15.153.41:8787/ws/node npm --workspace @harness/local-daemon run dev
```
