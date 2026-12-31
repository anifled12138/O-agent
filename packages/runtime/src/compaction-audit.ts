import type { ChatMessage } from '@harness/protocol';
import type { RuntimeTaskState } from './steering-intent.js';

type State = Partial<RuntimeTaskState>;
/** Stage 1 masks observations, 2 summarizes with a model, 3 uses local recovery.
 * passed describes the verified result after recovery. */
export interface CompactionAudit {
  stage: 1 | 2 | 3;
  passed: boolean;
  missingBeforeRecovery: string[];
  recoveredItems: string[];
}

function unique(values: (string | undefined)[]) {
  return [...new Set(values.filter((v): v is string => !!v?.trim()))];
}

/** Preserve plan order and original spelling. No clock, model, or shared mutable arrays. */
function activeFacts(state: State) {
  const resume = state.resumeSummary;
  const unverifiedModifiedFiles = unique(state.unverifiedModifiedFiles ?? resume?.unverifiedModifiedFiles ?? []);
  const verifiedModifiedFiles = unique(state.verifiedModifiedFiles ?? resume?.verifiedModifiedFiles ?? [])
    .filter(path => !unverifiedModifiedFiles.includes(path));
  const artifacts = unique([...state.artifacts ?? [], ...state.artifactPaths ?? [], ...resume?.artifactPaths ?? []]);
  const constraints = unique([...state.constraints ?? resume?.constraints ?? [],
    state.forbidWriteConstraint ?? resume?.forbidWriteConstraint]);
  return {
    constraints, forbidWriteConstraint: state.forbidWriteConstraint ?? resume?.forbidWriteConstraint,
    verifiedModifiedFiles, unverifiedModifiedFiles, deletedFiles: unique(state.deletedFiles ?? []),
    activeAsyncTaskIds: unique(state.activeAsyncTaskIds ?? []),
    activeBackgroundTaskIds: unique(state.activeBackgroundTaskIds ?? []),
    artifacts, evidencePaths: artifacts.filter(path => /(?:^|[\\/])\.o-artifacts[\\/].+/.test(path)),
  };
}

export function buildSessionHandoffDigest(state: State) {
  const plan = structuredClone(state.plan ?? state.resumeSummary?.remainingSteps ?? []);
  return {
    goal: state.goal ?? '', completedSteps: unique(state.completedSteps ?? []),
    completedPlanSteps: plan.filter(step => step.status === 'done'),
    remainingSteps: plan.filter(step => step.status !== 'done'),
    ...activeFacts(state), nextAction: state.nextAction,
  };
}

function requirements(state: State) {
  const digest = activeFacts(state);
  // Steering is committed to constraints in arrival order, including arbitrary corrections.
  return [
    ['不可违反约束', digest.constraints],
    ['后台任务', [...digest.activeAsyncTaskIds, ...digest.activeBackgroundTaskIds]],
    ['待验证变更', digest.unverifiedModifiedFiles],
    ['证据位置', digest.evidencePaths],
  ] as const;
}

// A longer ID or a backup filename is not proof that the exact item survived.
function contains(text: string, item: string, prose: boolean) {
  if (prose) return text.includes(item);
  // Each edge is independent: ASCII tokens can touch prose, Unicode names need a delimiter.
  const asciiPart = /[A-Za-z0-9_/@.\\-]/;
  const unicodePart = /[\p{L}\p{N}_/@.\\-]/u;
  const left = asciiPart.test(item[0]) ? asciiPart : unicodePart;
  const right = asciiPart.test(item.at(-1)!) ? asciiPart : unicodePart;
  for (let i = text.indexOf(item); i >= 0; i = text.indexOf(item, i + 1)) {
    // A standalone modification verb can introduce a Han path without a space.
    const verb = '已修改';
    const start = /^\p{Script=Han}/u.test(item) && text.endsWith(verb, i) ? i - verb.length : i;
    if (left.test(text[start - 1] ?? '')) continue;
    const end = i + item.length;
    if (!right.test(text[end] ?? '') ||
        (text[end] === '.' && !right.test(text[end + 1] ?? ''))) return true;
  }
  return false;
}

/** Audit the actual candidate, then verify the proposed suffix before publication. */
export function auditCompactionContinuity(before: State | undefined, messages: readonly ChatMessage[],
  after: State | undefined, stage: CompactionAudit['stage'] = 2) {
  const required = new Map<string, string>();
  for (const state of [before, after]) {
    if (!state) continue;
    for (const [label, values] of requirements(state))
      for (const value of values) required.set(value, label);
  }
  const missing = (view: readonly ChatMessage[]) => [...required].filter(([item, label]) =>
    !view.some(m => m.role !== 'system' && contains(m.content, item, label === '不可违反约束')));
  const gaps = missing(messages);
  const groups = new Map<string, string[]>();
  for (const [item, label] of gaps) {
    const values = groups.get(label) ?? [];
    values.push(item);
    groups.set(label, values);
  }
  const lines = Array.from(groups, ([label, items]) => label + '\uff1a' + items.join('\u3001'));
  const suffix = lines.length ? ['[工作现场回填]', ...lines].join('\n') : '';
  const remaining = suffix ? missing([{ role: 'user', content: suffix }, ...messages]) : [];
  if (remaining.length) throw new Error('Compaction recovery verification failed');
  const missingBeforeRecovery = gaps.map(([item]) => item);
  return { suffix, hasRequirements: required.size > 0, audit: { stage, passed: true, missingBeforeRecovery, recoveredItems: [...missingBeforeRecovery] } };
}

/** Check a host replacement too, retaining the initial audit when the default service already repaired it. */
export function mergeCompactionAudit(initial: CompactionAudit | undefined, final: CompactionAudit): CompactionAudit {
  if (!initial) return final;
  return { stage: final.stage, passed: initial.passed && final.passed,
    missingBeforeRecovery: unique([...initial.missingBeforeRecovery, ...final.missingBeforeRecovery]),
    recoveredItems: unique([...initial.recoveredItems, ...final.recoveredItems]) };
}
