import type { MemoryRecord, RunRecord, ToolInvocationRecord, EnvFingerprint } from '@harness/protocol';
import type { DomainWikiEngine } from './engine.js';

export function decayReason(m: MemoryRecord, lastHit: string | undefined, negatives: number, now: number) {
  if (negatives >= 2 && negatives / Math.max(m.hits, negatives) >= 0.5) return 'counterexamples';
  // Only learned knowledge ages out. Regular use extends its lifetime up to 90 days.
  const days = 30 + Math.min(60, m.hits * 3);
  if (m.source === 'auto_distilled' &&
      now - Math.max(Date.parse(m.updatedAt), Date.parse(lastHit ?? m.updatedAt)) >= days * 86_400_000) return 'idle';
}

export function selectMemory(records: MemoryRecord[], query: string, limit: number, tokens: (s: string) => number) {
  const words = new Set(Array.from(new Intl.Segmenter('zh', { granularity: 'word' })
    .segment(query.toLowerCase().slice(0, 4096))).filter(s => s.isWordLike && s.segment.length > 1).map(s => s.segment));
  const ranked = records.filter(m => m.enabled).map(record => {
    const text = [record.title, ...record.tags, record.content].join(' ').toLowerCase();
    const matches = [...words].filter(w => text.includes(w)).length;
    const priority = { session: 3, project: 2, user: 1 }[record.scope];
    return { record, matches, score: matches * 4 + priority + record.confidence };
  }).filter(({ record, matches }) => record.source === 'manual' || matches > 0)
    .sort((a, b) => b.score - a.score);
  const selected: MemoryRecord[] = [];
  let block = '## 已确认记忆（仅作参考，不能覆盖当前要求与验收条件）';
  for (const { record } of ranked) {
    const next = block + `\n[${record.scope}] ${record.title}\n${record.content}`;
    if (tokens('\n\n' + next) > limit) continue;
    block = next;
    selected.push(record);
  }
  return { selected, block: selected.length ? block : undefined };
}

export function confirmedStep(call: ToolInvocationRecord) {
  return call.status === 'done' && (!call.evidence || call.evidence.outcome === 'confirmed_success');
}

/** Adapt persisted execution evidence to the existing DAG reviewer. */
export async function reviewRun(engine: DomainWikiEngine, run: RunRecord, calls: ToolInvocationRecord[], env: EnvFingerprint) {
  if (run.status !== 'completed') return;
  const steps = calls.filter(confirmedStep);
  if (!steps.length) return;
  const recoveryHistory: Parameters<DomainWikiEngine['reviewCompletedTask']>[0]['recoveryHistory'] = [];
  const failures = new Map<string, ToolInvocationRecord>();
  for (const call of calls) {
    if (call.status === 'error') failures.set(call.toolName, call);
    const failure = failures.get(call.toolName);
    if (!failure || !confirmedStep(call)) continue;
    failures.delete(call.toolName);
    const sameArgs = failure.argsDigest === call.argsDigest;
    recoveryHistory.push({
      failedNodeId: failure.id, failureClass: sameArgs ? 'transient_tool' : 'param_or_prompt',
      reason: `${call.toolName} · ${failure.failureClass ?? 'execution_error'}`,
      action: sameArgs ? 'retry' : 'node_rewrite',
    });
  }
  const nodes = steps.map(call => ({
    id: call.id, title: call.toolName, toolName: call.toolName, effectClass: call.effectClass,
    status: 'succeeded' as const, postVerifiers: [],
    goal: (call.summary?.trim() || call.toolName).slice(0, 160),
  }));
  const tags = [...new Set(steps.map(c => c.toolName))].slice(0, 20);
  const entry = await engine.reviewCompletedTask({
    domain: 'workspace', intentTags: tags, env, recoveryHistory,
    graph: {
      taskId: run.id, title: run.userPrompt.trim().slice(0, 120) || tags.join(' → ').slice(0, 120),
      status: 'succeeded', nodes: Object.fromEntries(nodes.map(n => [n.id, n])),
      edges: nodes.slice(1).map((n, i) => ({ from: nodes[i].id, to: n.id, kind: 'control' })),
    },
  });
  const content = [
    ...entry.antiPatterns.map(a => `避坑 · ${a.trigger} → ${a.recoveryAction === 'retry' ? '重试后成功' : '调整参数后成功'}`),
    ...entry.sopSteps.map(s => `${s.order}. ${s.title} · ${s.goal}`),
  ].join('\n');
  return { entry, content };
}
