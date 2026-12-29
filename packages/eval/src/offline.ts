import type { EvalSuiteSummary } from '@harness/protocol';
import { summarize, type Report, type Trial } from './golden.js';

export type OfflineCheck = () => string | void | Promise<string | void>;

export async function scoreOffline<Id extends string>(
  suite: EvalSuiteSummary, modelId: string, titles: Record<Id, string>, checks: Record<Id, OfflineCheck>,
): Promise<Report> {
  const cases: Trial[] = [];
  for (const caseId of Object.keys(titles) as Id[]) {
    const start = performance.now();
    let title = titles[caseId];
    let failureReason: string | undefined;
    try {
      const metrics = await checks[caseId]();
      if (metrics) title += ' (' + metrics + ')';
    } catch (error) {
      failureReason = (error instanceof Error ? error.message : String(error)).slice(0, 650) || 'Check failed';
    }
    cases.push({
      caseId, title, category: caseId === 'browser-e2e-gate' ? 'fullstack_browser' : 'backend',
      passed: failureReason === undefined, durationMs: performance.now() - start, failureReason,
      promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0,
    });
  }
  // The protocol uses "mock" for offline runs. No model is invoked or billed.
  return { ...summarize('mock', modelId, cases), suiteId: suite.id };
}
