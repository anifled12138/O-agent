import { newId, type ModelUsage, type RunRecord, type RunStatus } from '@harness/protocol';
import { createInitialTaskState } from './context-manager.js';
import { RuntimeHookRegistry } from './hooks.js';
import type { AgentRuntimeStrategy, RuntimeStrategyRegistryPort } from './ports.js';
import { BudgetTracker, RunStateMachine } from './state-machine.js';
import { createProgressAdvisor, StepMonitor } from './step-monitor.js';
import { reviewBatch } from './pipeline/batch-review.js';
import { createCompactionBridge } from './pipeline/compaction-bridge.js';
import {
  assemblePrompt, injectSteering, prepareTools, restoreActivations, startConversation,
} from './pipeline/prompt-assembler.js';
import { acquireRunLease, startRun, finishRun } from './pipeline/run-lifecycle.js';
import { consumeModelTurn } from './pipeline/stream-consumer.js';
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
  const textSegments: string[] = [];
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

  const transitionTo = (next: RunStatus, reason?: string) => {
    const from = sm.current;
    sm.transition(next, reason);
    runRecord.status = sm.current;
    runRecord.stopReason = sm.isTerminal ? reason : undefined;
    runRecord.updatedAt = new Date().toISOString();
    params.persistence?.saveRun(runRecord);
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

  const release = acquireRunLease(ctx);
  try {
    restoreActivations(ctx);
    await startRun(ctx, runtimeStrategyId);
    const conversation = startConversation(ctx);
    const compactContext = createCompactionBridge(ctx, conversation, () => stepIndex);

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

      await compactContext();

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
        const prompt = await assemblePrompt(step, conversation, selection.exposedTools, verification.retry);
        const { allowance } = prompt;
        if (allowance.reason) {
          runRecord.budgetExhaustionReason = allowance.reason;
          transitionTo('budget_exhausted', allowance.message);
          break;
        }

        const { response, assistantTurn, text, reasoning } = await consumeModelTurn(step, prompt);
        if (reasoning) combinedReasoning += (combinedReasoning ? '\n\n' : '') + reasoning;
        if (text.trim()) textSegments.push(text.trim());
        if (!response || params.signal?.aborted) {
          transitionTo('cancelled', '用户主动停止生成');
          break;
        }
        if (budgetTracker.budget.maxTotalTokens && budgetTracker.usage.totalTokens > budgetTracker.budget.maxTotalTokens) {
          runRecord.budgetExhaustionReason = 'max_total_tokens';
          transitionTo('budget_exhausted', '已超出任务 Token 预算，停止后续操作');
          break;
        }
        // A truncated tool batch is unsafe to execute, even if some calls parsed.
        if (response.finishReason === 'length') {
          runRecord.budgetExhaustionReason = 'model_output_limit';
          transitionTo(
            'budget_exhausted',
            '模型输出达到单次响应长度上限（finishReason=length），结果不完整',
          );
          break;
        }

        if (!response.toolCalls.length) {
          await verification.verify(stepIndex, currentStepId, conversation.messages, response);
          continue;
        }

        conversation.messages.push({
          role: 'assistant',
          content: response.content,
          reasoning: response.reasoning,
          toolCalls: response.toolCalls,
        });

        const batch = await dispatchTools(step, journal, {
          lease, selection, knowledge: prompt.knowledge, response, turnId: assistantTurn.id,
          completedTools: conversation.completedTools,
        });
        await reviewBatch(step, journal, conversation.messages, assistantTurn.id, batchHooks, batch);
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
    if (!(err instanceof ReconciliationRequired)) throw err;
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
  } else if (runRecord.status === 'needs_reconciliation') {
    finalText = '任务已暂停。' + runRecord.stopReason;
  } else if (runRecord.status === 'cancelled') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}_（已由用户手动停止生成）_`;
  } else if (runRecord.status === 'failed') {
    finalText = `${combinedText ? `${combinedText}\n\n` : ''}> ❌ 任务未通过完成检查（状态：\`failed\`）：${
      runRecord.stopReason ?? '执行或验证失败'
    }`;
  } else if (!finalText) {
    finalText = '已完成上述操作。';
  }

  const usage: ModelUsage = {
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
