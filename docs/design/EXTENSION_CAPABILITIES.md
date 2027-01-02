# O-Agent V2 扩展能力审查与接入指南

## 先判断需求落在哪一层

用户想要新的计算、格式转换或数据处理逻辑时，可以用插件包发布纯计算工具。用户想要新的界面、命令或组合功能时，可以让客户端扩展按需调用这些工具和会话模型。两种情况都可以在运行时完成。要新增一种宿主特权，例如访问新的设备或协议，仍需要受信任的实现负责处理资源与授权。

本次覆盖 V2 的内核、工具发现、插件生命周期、模型、前端扩展、沙箱、任务调度、外部集成及审批路径。以下结论来自静态调用链检查和文末列出的测试。未进行生产环境渗透测试、真实付费调用或所有操作系统的兼容性验证。

## 用户和 AI 可直接完成的流程

1. 用户在「设置 → 扩展 → 可申请的能力与调用示例」查看已挂载能力。AI 调用 manage_client_extension，传入 {"action":"catalog"}。两者读取同一目录。目录包含能力 ID、版本标识、说明和输入结构。
2. 缺少纯计算逻辑时，AI 可使用 manage_plugin 创建工具。下面是一个单脚本创建参数示例。创建后重新查询目录，使用实际返回的 ID。已存在的工具应检查后更新，避免重复创建。

~~~json
{
  "action": "create",
  "name": "scale_value",
  "description": "将输入的数字翻倍，返回 value",
  "sampleInput": { "x": 3 },
  "sourceCode": "input => ({ value: input.x * 2 })"
}
~~~

3. 在扩展 plugin.json 的 client 中声明用途。下面的示例使用测试插件包 test.math。单脚本自动生成的插件包 ID 可能不同。只申请实际需要的能力。已有 modelPurpose 的插件继续可用，同一模型用途只能声明一次。

~~~json
{
  "client": {
    "entry": "client/entry.mjs",
    "execution": "trusted-main",
    "capabilityRequests": {
      "bundle.test.math.scale_value": "将报表中的数量翻倍，用于两期对比",
      "model.complete": "根据用户选择的内容撰写摘要"
    }
  }
}
~~~

4. 用户在「设置 → 扩展」逐项授权。AI 用 manage_client_extension 的 status 检查 extension.access。revision 缺失表示提供方不可用，allowed 为 false 表示当前版本不能调用。AI 可完成开发、预检和提示用户授权，不应替用户确认费用或自行修改授权。
5. 扩展在用户操作或订阅事件中调用。模型只接收调用方显式传入的文本消息，不自动拼接会话历史，不写笔记、标题或聊天记录。需要写回时单独验证写入结果。

~~~js
const catalog = await ctx.host.listCapabilities()
const { value } = await ctx.host.invoke('bundle.test.math.scale_value', { x: 13 })
const { content } = await ctx.host.complete({
  sessionId,
  messages: [
    { role: 'system', content: '用一句话概括以下统计结果。' },
    { role: 'user', content: JSON.stringify({ value }) }
  ]
})
~~~

调用失败时保留原数据。400 表示输入或授权请求不符合当前契约，403 表示缺少声明、信任或授权，404 表示会话不存在，409 表示提供方不可用或版本变化，422 表示工具执行失败或模型输出不完整，502 表示提供方调用异常。重新读取目录与扩展状态后，根据原因处理，避免循环重试、要求用户复制密钥或切换到更宽的权限。

## 架构检查结果

| 路径 | 已有能力和主要缺口 | 本次处理或建议 | 代码入口 |
| --- | --- | --- | --- |
| 内核与发现 | 内核支持按作用域注册、卸载和按执行轮次固定工具。旧搜索逻辑按名字隐藏兼容工具，其他提供方的同名工具也会消失 | 已按内置契约 ID 过滤。扩展目录仅投影可调用的条目 | packages/kernel/src/microkernel.ts、apps/server/src/plugins/tool-search.ts |
| 模型 | 用户能配置服务商。之前只有模型专用授权和接口，新增用途容易重复造一套 | 已统一到 model.complete。旧接口和已保存的模型授权兼容。模型协议适配仍由 provider 维护 | packages/provider/src/client.ts、apps/server/src/plugins/extension-capabilities.ts |
| 版本化工具 | 插件包支持管理、试跑、启停、回滚。客户端缺少按工具复用路径 | 已自动收录挂载中的只读 L1 和 L2 插件包工具。L2 仍须满足本地验证。按提供方摘要和调用方版本核对权限 | apps/server/src/plugin-bundle-runtime.ts、apps/server/src/plugins/client-extension-service.ts |
| 宿主服务 | 内核有通用注册表，直接公开内部服务会暴露过多能力 | 新增 provideExtensionOperation，按作用域显式发布，校验输入，卸载后撤下。新增宿主原语仍需实现受控适配 | packages/kernel/src/service-registry.ts、apps/server/src/plugins/extension-capabilities.ts |
| 受信任前端 | 可注册界面、命令和少数工作台事件，拥有主窗口环境与 apiFetch。开发稿本地默认信任 | 新增统一目录、逐项授权与撤销。主窗口内的插件仍属于受信任代码，不能依靠此开关防御恶意扩展 | apps/web/src/extensions/runtime.ts、apps/web/src/extensions/types.ts |
| 隔离面板 | iframe 使用 MessagePort，支持本包工具和私有 KV。需要交互审批时会被拒绝，无法直接跨包调用 | 保留现有隔离。优先在父窗口增加可审查的授权请求和恢复流程，再接目录。不能把主窗口凭据交给面板 | apps/server/src/routes/ui-plugins.ts、apps/web/src/components/plugins/SandboxIframeHost.tsx |
| L3 资源访问 | 文件、网络和密钥由 broker 检查，hostBridges 只支持经验证的系统派生 web_fetch | 新增资源操作需同时调整协议、审计与沙箱。应把受审查的操作描述与授权检查集中到 broker，继续禁止通用宿主对象透传 | packages/protocol/src/capability.ts、packages/sandbox/src/broker.ts、apps/server/src/plugins/extensions/track9-plugin-lifecycle.ts |
| 自动化和事件 | 后台工作流消费持久事件，支持定时和触发器，不依赖渲染器在线 | 持久保存去重键、游标、执行记录和工作流状态；重启将执行中任务标为 interrupted，避免盲目重放外部副作用 | apps/server/src/plugins/extension-workflows.ts、apps/server/src/ops/webhooks.ts、apps/server/src/scheduler.ts |
| MCP 和外部工具 | 已连接且启用的 MCP 工具按提供方版本进入目录 | 仅允许逐次授权，不相信外部自报的只读标记；调用绑定本机主会话和当前工具摘要 | apps/server/src/plugins/extension-capabilities.ts |
| 会话、文件、记忆和笔记 | 已提供会话正文、条件改名、工作区文件、记忆和知识检索、浏览器检查及本地通知 | 资源操作检查本机主会话，文件读取继续执行宿主权限策略，改名校验原标题并回读 | apps/server/src/plugins/extension-resources.ts |
| 定时任务、子代理与分支 | 各有独立身份、权限和可见范围。普通工具租约不包含分支临时工具 | 新目录不继承对话审批，不读取分支覆盖层。后续按调用者和资源范围分别授权 | packages/kernel/src/microkernel.ts、apps/server/src/approval.ts、apps/server/src/plugins/branch-staging.ts |

## 宿主维护者的接入约定

原生插件可在 setup 中调用 provideExtensionOperation(kernel, scope, op)。info 提供唯一 id、用途说明、revision 和对象 inputSchema。invoke 接收通过校验的输入和取消信号。实现应只返回允许公开的结果，负责资源范围、费用、敏感数据以及领域校验。语义或权限扩大时必须更改 revision。bundle. 保留给动态工具。普通内部服务不会自动出现在目录中。新增能力无需增设一组 HTTP 路由、前端按钮和独立的授权存储。

授权记录绑定扩展 ID、来源、模块版本、能力 ID 和提供方版本。禁用扩展、撤销信任或退出开发态会清除授权。工具提供方暂时停用时调用失败，仍可撤销已有授权。完全相同的版本恢复时可能重新匹配未撤销的记录。请求开始和返回时均检查状态，无法撤回已经送达服务商的消息或取消已经产生的费用。

授权支持单次、会话、工作区和版本范围，以及用户配置的调用次数与预扣预算。预扣金额不是供应商实账，失败或取消的请求也可能已经产生费用。桌面授权经主进程原生对话框确认，独立服务通过终端一次性确认码确认；嵌入宿主须显式接入 confirmExtensionAccess。主窗口代码仍可访问与用户界面相同的管理接口，能力授权不把 trusted-main 变成不可信代码沙箱。安装不可信代码应使用隔离面板。

后台命令首轮默认唤醒；自动续跑派生的成功检查默认只保存任务结果，失败仍会唤醒。wakeOnCompletion=false 仅保存结果，true 显式请求继续处理，不以固定次数阻断续跑。新用户轮次重置默认策略。运行状态保存仅更新运行拥有的字段，不能恢复旧标题、权限或模型设置。

## 回归验证与设计参考

- apps/server/tests/client-extensions.test.ts 覆盖目录一致性、授权持久化、保存失败、升级失效、停用、离线撤销、输入校验、宿主服务卸载和模型响应裁剪。
- apps/server/tests/unified-command-lifecycle.test.ts 覆盖并发标题及设置保存、重新打开数据库、后台通知策略与用户轮次重置。自动标题示例使用中文冒号分隔类型与叙述，发送完整清洗后的对话，不按固定字符数或轮数静默截断。
- 宿主收尾参考 [Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/) 的用户轮次与工具循环区分，以及 [长期运行 Agent 的 harness 实践](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) 对持久进度和结果验证的要求。
- apps/server/tests/v23-tool-search-multitoken.test.ts 与 v39-unified-abstractions-and-bridge.test.ts 分别检查独立工具发现和内置兼容入口。
- 参考 [MCP Tools 的发现和调用约定](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)、[VS Code 扩展模型 API](https://code.visualstudio.com/api/extension-guides/ai/language-model) 和 [Design Patterns for Securing LLM Agents against Prompt Injections](https://arxiv.org/abs/2506.08837)。本地授权形态及限制以本项目实现为准。
