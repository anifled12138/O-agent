# Runtime 生命周期与事件回放

## 插件接入

在内核插件的 setup 中将注册绑定到当前 scope。优先级数值越小越早执行。同 ID 替换后，旧 scope 释放不会删除新注册。卸载阻止后续分发，已经开始的异步回调仍可能执行完毕。

```ts
hooks.register({
  id: 'workspace:review',
  priority: 50,
  beforeRunComplete({ verification }) {
    if (verification?.status === 'skipped') {
      return { action: 'reject', reason: '本工作区要求提供验收证据' };
    }
  },
}, scope);

kernel.events.subscribe(event => {
  if (event.kind === 'run.step_ended') recordTiming(event);
}, scope);
```

## 执行边界

- beforeStep 在模型和上下文压缩前执行。返回 reject 会将任务置为 failed。显式预算检查在此之前执行。
- beforeToolCall 参与工具决策。aroundToolExecution 最多调用一次 next。afterToolCall 抛错不会把已经完成的操作重记为失败。并行批次等待全部调用结算后再释放租约。
- afterToolBatch 可以追加提示，请求缩短失败输出时先将完整日志写入工作区，再把同一份引用交给模型和持久层。服务端默认安装 core:progress-advisor。交互运行默认不设步数、请求、时长、连续失败或无进展上限，关闭提醒不影响显式预算。直接调用 runAgentRuntime 且提供自定义 hooks 时，调用方自行注册 createProgressAdvisor()。
- afterVerification 在报告保存后收到副本。通过、跳过或无法验证时，beforeRunComplete 可以返回 reject 或 continue 和非空 reason。reject 优先，同级续跑只采用第一个。续跑计入运行预算。独立验证失败时，模型会收到失败证据，重复的失败摘要和详情才计为无进展。调用方可以显式设置 maxVerificationAttempts。用户在结束前送达的 steer 优先于自动续跑，follow_up 留给下一项任务。
- onRunEnd 在终态提交后执行。观察者异常不能推翻终态。服务端用 run.hook_failed 记录钩子名和阶段，不记录原始异常。failClosed 钩子可以中断执行中的阶段。
- run.step_started 与 run.step_ended 围绕已取得租约的模型步骤。结束事件的 status 是释放时运行状态，最终结果以 task.* 终态事件为准。未开始的步骤没有事件对。进程崩溃可能留下未配对的开始记录。

## 上下文与续写

完成提示钩子和工具装配后，Runtime 根据最近一次真实输入用量及新增消息和工具定义的校准估值判断是否需要压缩。缺少用量时保留估值并标明 estimated。临时观测只用于当前请求。

- 先试算折叠旧工具结果。若用量降到窗口的 60% 以内或节省至少四分之一窗口，保留助手推理、调用和最近一组完整消息，写入可恢复的工具结果引用，记录 context.observation_masked。
- 否则沿用原始前缀追加摘要指令，丢弃分析块，再附上去重的工作现场。请求计入预算。摘要服务报错或输入超窗时，本地工作区保存完整历史文件，事件记录降级原因。
- 压缩锚点以专用 ID 的 guidance 记录追加，内容为不含系统提示和临时观测的消息数组。宿主应使用 hydrateTurnsToMessages 回放。写入后回读成功才切换前缀。原始审计记录不删除。后续请求使用会话与锚点生成的 promptCacheKey。
- turn.continuation 标记文本续写、工具参数恢复、超窗恢复或传输重试。截断的工具批次不会执行。传输错误后的重试丢弃未提交的文字，已经实时显示的增量是临时预览，最终以 run_finished 为准。连续没有新增文本时运行进入 interrupted。
- 租约续期抛错时中止运行信号。宿主提供 getActiveLease 时还会回读运行 ID、持有者和到期时间，校验失败同样中止。验证命令的标准输出和错误直接写入工作区 .o-artifacts，报告包含文件路径和内容摘要。仅调用方指定 timeoutMs 时启用命令超时。

## 读取事件

GET /api/v2/events?afterId=start&taskId=SESSION&limit=100 按写入顺序返回 events、nextCursor 和 hasMore。下一页把 nextCursor 作为 afterId。保持 taskId 和 kind 筛选条件一致。空页返回原游标。limit 范围 1 到 1000。未知游标返回 HTTP 400。不传 afterId 时仍返回最近事件、链路校验与统计。

服务端在 SQLite 写事务内确定父事件和序号，提交后才向本进程观察者分发只读快照。异步监听器按调用顺序启动，不保证完成顺序。失败计入 observerFailures，不会重试。其他进程写入和历史导入通过回放接口读取。需要可靠消费的插件应保存游标并按事件 ID 去重。

事件回放不会重新执行工具。单条事件、运行状态、工作区效果和外部服务之间没有跨资源事务。不要把口令、原始工具参数或模型推理写进插件事件。

## Hook 超时与卸载

每个注册可以设置正整数 timeoutMs，默认 15000 毫秒。插件可监听 ctx.hookSignal 完成协作取消。超时会记录 run.hook_failed 和 timedOut，普通插件让流程继续，failClosed 插件中断当前阶段。已提交终态的 onRunEnd 只记录错误。aroundToolExecution 在等待 next() 期间暂停计时，下游完成后重新计时。迟到的 next() 会被拒绝，已开始的工具不会再次派发。

RuntimeHookRegistry.inFlight 提供在途计数，drain(id?) 等待当前回调。Scope.beforeDispose 先移除入口并等待在途回调，再释放插件资源。超时回调有额外 1 秒协作清理时间，随后解除等待。JavaScript 同线程定时器不能抢占同步死循环，也不能强制撤销第三方插件在外部系统中的操作。插件应在异步操作后、写入前检查 hookSignal。

## 共享收件箱

服务端 SteeringQueue 使用 session_inbox。steer 在下一个安全边界读取，follow_up 在当前运行结束后按写入顺序启动。运行中产生的后台通知作为 guidance 进入上下文，不作为用户约束。空闲时只合并后台通知。服务启动会尝试恢复没有活动租约的待运行消息，单独的 steer 等待用户恢复会话。只读模式及 CLI 初始化不自动启动其他会话。

待处理行和运行历史在同一 SQLite 保存点内确认。分发失败且尚未写入历史时保留消息。交付表示运行历史已收录，不能保证模型已响应或外部操作恰好执行一次。用户主动停止会清除该会话待处理的用户指令，保留后台通知。

## 周期提醒

StepMonitor 记录本轮运行中的批次摘要和各文件的连续状态摘要。工作区归因插件将已确认的 CAS 变更直接传给监视器，不新增全量扫描。文件初始内容也参与比较。周期 2 或 3 的完整模式重复两轮后，run.step_reviewed.cycle 记录来源、周期和轮数。文件振荡包括路径。core:progress-advisor 对同一连续模式只提示一次，不自动回滚文件。用户插话或验证修复会重置窗口。
