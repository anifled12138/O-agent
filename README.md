# 基于微内核架构的能力自举智能体协同平台 V1.0（O-Agent）

面向复杂长程工程任务的端云协同、插件化微内核与能力自举智能体软件平台，采用全栈 TypeScript Monorepo 架构，同时支持 Windows 桌面客户端与 Linux 云端服务同构部署。

## 核心架构模块

- [`packages/protocol`](packages/protocol)：强类型事件树、三级能力契约、任务步骤 DAG、副作用协议与端云接管协议。
- [`packages/kernel`](packages/kernel)：时空可组合微内核（`Scope`/`Disposer` LIFO 自动副作用回收、`Epoch` 两阶段原子热挂载、`TurnLease` 并发排空与 O(1) 回滚）及热插拔基座插件。
- [`packages/sandbox`](packages/sandbox)：静态代码安全审计、L1/L3 独立 Worker 隔离沙箱、零信任 `HostResourceBroker`（符号链接路径防穿越、SSRF 防私网、密钥白名单隔离）。
- [`packages/bootstrap`](packages/bootstrap)：`L1 Fragment -> L2 Capsule -> L3 Release` 三级能力渐进自举与 100% 确定性证据回放等价门控。
- [`packages/dag`](packages/dag)：并行 ReAct-DAG 编排、工作区 CAS 快照检查点、局部步骤回滚与最小失效闭包恢复引擎。
- [`packages/wiki`](packages/wiki)：经验笔记沉淀、上下文按需检索与多步工作流复用。
- [`packages/sync`](packages/sync)：端云同构上下文无损接管、远程节点隧道调度与能力自动迁移。
- [`apps/server`](apps/server)：单进程轻量控制面、云端同构 Runtime、WebSocket 反向节点中继、SQLite (`node:sqlite`) 持久化与 SHA-256 事件链审计。
- [`apps/web`](apps/web)：现代化中文交互界面（React 19 + Vite 6 + Tailwind CSS v4）。
- [`apps/desktop`](apps/desktop)：独立 Windows 桌面应用（Electron 44，内置服务托管、系统托盘与无感本地鉴权）。

## 让用户和 AI 扩展能力

在「设置 → 扩展」中查看可申请的能力、输入结构和调用示例。AI 可用 `manage_client_extension` 的 `catalog` 操作查询同一目录。已启用的纯计算插件包工具可由其他受信任的前端扩展申请使用，模型调用沿用会话配置。

参见[扩展能力审查与接入指南](docs/design/EXTENSION_CAPABILITIES.md)，了解如何发布工具、声明用途、授权和撤销，以及哪些操作仍需要宿主支持。

## 开发与构建

```bash
npm install
npm run typecheck
npm test
npm run build

# 启动服务（默认 http://127.0.0.1:8787）
npm --workspace @harness/server run start

# 打包 Windows 桌面端
npm run build:desktop
```
