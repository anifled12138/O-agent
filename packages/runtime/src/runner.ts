import { newId, sha256Hex, type ModelUsage, type RunRecord, type RunStatus } from '@harness/protocol';
import { checkpoint, planDecision, remaining, stopRequest } from './pipeline/plan-continuation.js';
import { isInquiry } from './steering-intent.js';
import { createInitialTaskState } from './context-manager.js';
import { RuntimeHookRegistry } from './hooks.js';
import type { AgentRuntimeStrategy, RuntimeStrategyRegistryPort } from './ports.js';
import { BudgetTracker, RunStateMachine } from './state-machine.js';
import { createProgressAdvisor, StepMonitor } from './step-monitor.js';
import { reviewBatch } from './pipeline/batch-review.js';
import { createCompactionBridge } from './pipeline/compaction-bridge.js';
import {
  injectSteering, prepareTools, restoreActivations, startConversation,
} from './pipeline/prompt-assembler.js';
import { LeaseLost, acquireRunLease, startRun, finishRun } from './pipeline/run-lifecycle.js';
import { requestTurn } from './pipeline/request-turn.js';
import { incompleteTools } from './pipeline/stream-consumer.js';
import { dispatchTools, ReconciliationRequired } from './pipeline/tool-dispatcher.js';
import { ToolJournal, type RunAgentParams, type RunAgentResult, type RunContext } from './pipeline/types.js';
import { createVerificationLoop } from './pipeline/verification-loop.js';

export { withKnowledge, currentToolDiscovery, isCoreTool } from './pipeline/prompt-assembler.js';
export type { RuntimeEvent, RuntimeToolExecResult, RunAgentParams, RunAgentResult } from './pipeline/types.js';

export const linearRuntimeStrategy: AgentRuntimeStrategy = {
  descriptor: {
    id: 'react-linear',
    name: '单线 ReAct 引擎',
    description: '按顺序执行 ReAct 步骤，保持模型请求的上下文前缀稳定，支持流式回复。',
    capabilities: { streaming: true },
  },
  run: runAgentRuntime,
};

/**
 * Standalone, Durable Agent Runtime Loop.
 * Decoupled from HTTP/UI: enforces state transitions, multi-dimensional budgets,
 * lossless cross-turn tool history, in-turn compaction, artifact spilling,
 * real-time steering, lifecycle hooks, failure loop detection, and post-execution verification.
 */
export async function runAgentRuntime(params: RunAgentParams): Promise<RunAgentResult> {
  const stop = new AbortController();
  params = { ...params, signal: params.signal ? AbortSignal.any([params.signal, stop.signal]) : stop.signal };
  const runId = params.runId ?? newId('run');
  const runtimeStrategyId = params.runtimeStrategyId ?? linearRuntimeStrategy.descriptor.id;
  // External workers use complete() as a local dispatcher that checks its own mounted
  // entry point. There is no model to request activation in this strategy.
  const externalWorker = params.kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry')
    ?.get(runtimeStrategyId)?.descriptor.capabilities.externalWorker;
  const branchId = params.branchId ?? 'main';
  const getActiveStepId = () => params.resolveStepId?.() || `turn_${runId}`;
  const now = new Date().toISOString();
  const sm = new RunStateMachine('created');
  const budgetTracker = new BudgetTracker(params.budget, undefined, params.interactive);
  const policy = params.modelClient.config;
  if (policy.taskTokens) {
    budgetTracker.budget.maxTotalTokens = Math.min(budgetTracker.budget.maxTotalTokens ?? Infinity, policy.taskTokens);
  }
  const monitor = new StepMonitor();
  const batchHooks = params.hooks ?? new RuntimeHookRegistry();
  if (!params.hooks) batchHooks.register(createProgressAdvisor());
  const taskState = createInitialTaskState(params.userPrompt, params.initialTaskState);
  const journal = new ToolJournal();
  const { invocations, artifacts } = journal;
  if (params.initialTaskState?.resumeSummary) {
    for (const path of taskState.unverifiedModifiedFiles ?? []) journal.mutatedPaths.push(path);
    journal.hasMutations = journal.mutatedPaths.length > 0;
  }
  const textSegments: string[] = [];
  let hasFinalReply = false;
  let planNudges = 0;
  let continuing = false;
  const fragments = new Set<string>();
  const thinkingFragments = new Set<string>();
  let combinedReasoning = '';
  let stepIndex = 0;

  const runRecord: RunRecord = {
    id: runId,
    sessionId: params.sessionId,
    parentRunId: params.parentRunId ?? null,
    status: sm.current,
    budget: budgetTracker.budget,
    usage: budgetTracker.usage,
    ownerRuntimeId: params.kernel.runtimeId,
    ownerPid: process.pid,
    workspaceDir: params.workspaceDir,
    userPrompt: params.userPrompt,
    taskState,
    createdAt: now,
    updatedAt: now,
  };

  const persistState = (withCheckpoint: boolean) => {
    if (withCheckpoint) {
      taskState.resumeSummary = checkpoint(taskState, artifacts);
      taskState.updatedAt = runRecord.updatedAt;
    } else delete taskState.resumeSummary;
    params.persistence?.saveRun(runRecord);
    if (params.persistence && taskState.resumeSummary) {
      const saved = params.persistence.getRun(runId)?.taskState as typeof taskState | undefined;
      if (JSON.stringify(saved?.resumeSummary) !== JSON.stringify(taskState.resumeSummary))
        throw new Error('Resume checkpoint persistence failed');
    }
  };

  const transitionTo = (next: RunStatus, reason?: string) => {
    if (stop.signal.reason instanceof LeaseLost) {
      next = 'interrupted';
      reason = stop.signal.reason.message;
    }
    const from = sm.current;
    sm.transition(next, reason);
    runRecord.status = sm.current;
    runRecord.stopReason = sm.isTerminal ? reason : undefined;
    runRecord.updatedAt = new Date().toISOString();
    persistState(next === 'interrupted' || next === 'budget_exhausted' || next === 'waiting_user');
    params.kernel.events.append({
      taskId: params.sessionId, kind: 'run.status_changed',
      payload: { runId, branchId, stepIndex, from, to: next },
    });
    params.emit?.({ type: 'run_status', runId, status: sm.current, reason });
  };

  const ctx: RunContext = {
    params, runRecord, taskState, branchId, getActiveStepId, transitionTo, budgetTracker, monitor,
  };
  const verification = createVerificationLoop(ctx, journal);

  const release = acquireRunLease(ctx, stop);
  try {
    restoreActivations(ctx);
    await startRun(ctx, runtimeStrategyId);
    const conversation = startConversation(ctx);
    const compactContext = createCompactionBridge(ctx, conversation, () => stepIndex, journal);

    while (!sm.isTerminal) {
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户主动取消运行');
        break;
      }

      const budgetCheck = budgetTracker.checkBeforeStep();
      if (budgetCheck.exhausted) {
        runRecord.budgetExhaustionReason = budgetCheck.reason;
        transitionTo('budget_exhausted', budgetCheck.message);
        break;
      }
      injectSteering(ctx, stepIndex, conversation);

      if (remaining(taskState).length && stopRequest.test(conversation.effortPrompt.trim())) {
        transitionTo('interrupted', '用户要求停止');
        break;
      }
      stepIndex++;
      const gate = await verification.beforeStep(stepIndex);
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户已停止运行');
        break;
      }
      if (gate) {
        transitionTo('failed', gate.reason);
        break;
      }


      const currentStepId = getActiveStepId();
      const lease = params.kernel.acquireLease({
        branchId: params.branchId,
      });
      try {
        params.kernel.events.append({
          taskId: params.sessionId, kind: 'run.step_started',
          payload: { runId, branchId, stepIndex, stepId: currentStepId, epoch: lease.epoch },
        });
        const step = { ...ctx, stepIndex, currentStepId };
        const selection = prepareTools(step, lease, externalWorker);
        const turn = await requestTurn(step, conversation, selection, verification.retry, compactContext);
        if (!turn) break;
        const { response, assistantTurn, text, reasoning, prompt } = turn;
        if (reasoning) combinedReasoning += (combinedReasoning ? '\n\n' : '') + reasoning;
        const brokenCall = response && incompleteTools(response);
        const duplicate = continuing && !brokenCall && !response?.toolCalls.length &&
          (!text.trim() || fragments.has(text.trim()) || textSegments.at(-1)?.trimEnd().endsWith(text.trim()));
        if (!duplicate && !brokenCall && text) {
          if (continuing) textSegments[textSegments.length - 1] += text;
          else textSegments.push(text);
        }
        if (!response || params.signal?.aborted) {
          transitionTo('cancelled', '用户主动停止生成');
          break;
        }
        if (!duplicate && (!brokenCall || response.content)) params.persistence?.appendTurn(assistantTurn);
        if (budgetTracker.budget.maxTotalTokens && budgetTracker.usage.totalTokens > budgetTracker.budget.maxTotalTokens) {
          runRecord.budgetExhaustionReason = 'max_total_tokens';
          transitionTo('budget_exhausted', '已超出任务 Token 预算，停止后续操作');
          break;
        }
        const appendContinuation = (content: string, reason: string) => {
          if (response.content) conversation.messages.push({
            role: 'assistant', content: response.content, reasoning: response.reasoning,
          });
          conversation.messages.push({ role: 'user', content });
          params.persistence?.appendTurn({
            id: newId('turn'), runId, sessionId: params.sessionId, stepIndex, stepId: currentStepId,
            branchId, role: 'guidance', content, createdAt: new Date().toISOString(),
          });
          params.kernel.events.append({ taskId: params.sessionId, kind: 'turn.continuation',
            payload: { runId, branchId, stepIndex, reason } });
        };
        const thinkingDigest = !brokenCall && response.finishReason === 'length' && !text.trim() && reasoning.trim()
          ? sha256Hex(reasoning.trim())
          : undefined;
        const thinkingOnlyLength = Boolean(thinkingDigest && !thinkingFragments.has(thinkingDigest));
        if (duplicate || (!brokenCall && response.finishReason === 'length' && !text.trim() && !thinkingOnlyLength)) {
          transitionTo('interrupted', '模型未提供新的续写内容');
          break;
        }
        if (brokenCall || response.finishReason === 'length') {
          if (thinkingOnlyLength && thinkingDigest) {
            thinkingFragments.add(thinkingDigest);
            continuing = false;
            fragments.clear();
          } else {
            thinkingFragments.clear();
            continuing = !brokenCall;
            if (continuing) fragments.add(text.trim());
            else fragments.clear();
          }
          const content = brokenCall
            ? '工具调用被截断或参数 JSON 无效，整批调用均未执行。请拆分为更小的步骤，用完整参数重新调用。'
            : thinkingOnlyLength
              ? '上一步思考过程达到单次输出上限，未能产出正文或工具调用。请精简推理过程，直接给出下一步工具调用或最终回复。'
              : '请从中断处直接继续，不要重复已输出内容';
          appendContinuation(content, brokenCall ? 'incomplete_tools' : thinkingOnlyLength ? 'thinking_length' : 'length');
          budgetTracker.recordStep({ allToolsFailed: false, madeProgress: !brokenCall && !thinkingOnlyLength });
          continue;
        }

        thinkingFragments.clear();
        const answer = continuing ? textSegments.at(-1) : response.content;
        continuing = false;
        fragments.clear();
        if (!response.toolCalls.length) {
          const pending = params.steeringQueue?.listPending(params.sessionId).filter(item => item.mode === 'steer');
          if (pending?.length && pending.every(isInquiry)) injectSteering(ctx, stepIndex, conversation);
          const steering = pending?.some(item => !isInquiry(item));
          if (steering) planNudges = 0;
          const decision = !steering && !externalWorker && response.finishReason === 'stop'
            ? planDecision(taskState, answer ?? '', planNudges) : undefined;
          if (decision?.interrupt) {
            transitionTo('interrupted', decision.interrupt);
            break;
          }
          if (decision?.guidance) {
            planNudges++;
            appendContinuation(decision.guidance, 'unfinished_plan');
            budgetTracker.recordStep({ allToolsFailed: false, madeProgress: false });
            continue;
          }
          hasFinalReply = Boolean(answer?.trim());
          await verification.verify(stepIndex, currentStepId, conversation.messages, response, answer);
          continue;
        }

        conversation.messages.push({
          role: 'assistant',
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
        });

        // All accepted plan changes pass through tool dispatch.
        planNudges = 0;
        const batch = await dispatchTools(step, journal, {
          lease, selection, knowledge: prompt.knowledge, response, turnId: assistantTurn.id,
          completedTools: conversation.completedTools, tokenRatio: conversation.calibration.ratio,
        });
        await reviewBatch(step, journal, conversation.messages, assistantTurn.id, batchHooks, batch);
        injectSteering(ctx, stepIndex, conversation);
        // Crash recovery can mark a running row interrupted without re-entering this loop.
        if (params.persistence) {
          runRecord.updatedAt = new Date().toISOString();
          runRecord.usage = { ...budgetTracker.usage };
          persistState(Boolean(taskState.plan?.length || taskState.unverifiedModifiedFiles?.length));
        }
      } finally {
        try {
          await lease.release();
        } finally {
          params.kernel.events.append({
            taskId: params.sessionId, kind: 'run.step_ended',
            payload: { runId, stepIndex, branchId, stepId: currentStepId, status: sm.current },
          });
        }
      }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof ReconciliationRequired) {
      transitionTo('needs_reconciliation', errMsg);
    } else if (!sm.isTerminal) {
      if (params.signal?.aborted) {
        transitionTo('cancelled', '用户主动停止生成');
      } else {
        transitionTo('failed', errMsg);
      }
    }
    const aborted = params.signal?.aborted && (err === params.signal.reason ||
      (err instanceof Error && err.name === 'AbortError'));
    if (!(err instanceof ReconciliationRequired) && !aborted) throw err;
  } finally {
    try {
      await finishRun(ctx, runtimeStrategyId, stepIndex, invocations.length, verification.lastReport);
    } finally {
      release?.();
    }
  }

  const combinedText = textSegments.join('\n\n').trim();
  let finalText = combinedText;
  if (runRecord.status === 'budget_exhausted') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}> ⚠️ 任务尚未完成（状态：\`budget_exhausted\`）：${
      runRecord.stopReason ?? '已达到运行预算上限'
    }。如需继续，请回复「继续」或调整预算。`;
  } else if (runRecord.status === 'interrupted') {
    finalText = [combinedText, '任务已中断：' + runRecord.stopReason].filter(Boolean).join('\n\n');
  } else if (runRecord.status === 'needs_reconciliation') {
    finalText = [combinedText, '任务已暂停。' + runRecord.stopReason].filter(Boolean).join('\n\n');
  } else if (runRecord.status === 'cancelled') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}_（已由用户手动停止生成）_`;
  } else if (runRecord.status === 'failed') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}> ❌ 任务未通过完成检查（状态：\`failed\`）：${
      runRecord.stopReason ?? '执行或验证失败'
    }`;
  } else if (runRecord.status === 'completed' && !hasFinalReply) {
    // Never promote a progress paragraph or an empty provider response into a delivery claim.
    const report = verification.lastReport;
    const done = invocations.filter(call => call.status === 'done').length;
    const counts = invocations.length ? `工具执行成功 ${done}/${invocations.length} 次。` : '';
    const evidence = report?.status === 'passed' && report.checks.length
      ? `验收检查通过 ${report.checks.length} 项。` : '没有可确认交付的验收结果。';
    finalText = [combinedText, '本轮未生成最终答复。' + counts + evidence].filter(Boolean).join('\n\n');
  }

  const usage: ModelUsage = {
    ...(runRecord.usage.estimated && { estimated: true }),
    promptTokens: runRecord.usage.promptTokens,
    completionTokens: runRecord.usage.completionTokens,
    cachedPromptTokens: runRecord.usage.cachedPromptTokens,
    totalTokens: runRecord.usage.totalTokens,
  };

  params.emit?.({
    type: 'run_finished',
    run: runRecord,
    finalText,
    verification: verification.lastReport,
  });

  return {
    run: runRecord,
    finalText,
    reasoning: combinedReasoning || undefined,
    usage,
    invocations,
    artifacts,
    verification: verification.lastReport,
  };
}
