import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { BudgetTracker, createInitialTaskState, defaultContextCompactor, type RuntimeTaskState } from '@harness/runtime';
import { buildSessionHandoffDigest, compactSessionContext } from '../src/compaction.js';
import { HarnessStore } from '../src/store.js';

let root: string;
let store: HarnessStore;
const sessionId = 'review';
const evidence = '.o-artifacts/review output.log';
const state: RuntimeTaskState = {
  ...createInitialTaskState('review release'), constraints: ['switch to staging'], forbidWriteConstraint: '别再改文件',
  activeBackgroundTaskIds: ['job-4'], unverifiedModifiedFiles: ['src/new.ts'], verifiedModifiedFiles: ['src/old.ts'],
  plan: [{ id: 'read', title: 'inspect', status: 'done' }, { id: 'verify', title: 'check', status: 'in_progress' }],
};
const facts = ['switch to staging', '别再改文件', 'job-4', 'src/new.ts', evidence];
function open() { store = new HarnessStore(join(root, 'session.db')); }
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'v9-handoff-'));
  open();
  const createdAt = state.updatedAt;
  store.saveSession({ id: sessionId, title: 'review', providerId: null, model: null, executionNodeId: 'local',
    workspaceDir: root, permissionProfile: 'workspace_auto', status: 'idle', planSteps: [], createdAt, updatedAt: createdAt });
  store.saveMessage({ id: 'first', sessionId, role: 'user', content: 'review release', toolCalls: [], createdAt });
  store.runtime.saveRun({ id: 'run', sessionId, status: 'interrupted', taskState: state, userPrompt: state.goal,
    ownerRuntimeId: 'local', ownerPid: process.pid, workspaceDir: root, createdAt, updatedAt: createdAt,
    budget: {}, usage: new BudgetTracker().usage });
  store.runtime.saveArtifact({ id: 'proof', runId: 'run', sessionId, kind: 'verification_log', name: 'log',
    relPath: evidence, bytes: 0, digest: 'test', createdAt });
});
afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function request() {
  const modelClient = new MockModelClient(() => ({ content: 'review release', toolCalls: [], model: 'mock',
    finishReason: 'stop', latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } }));
  return { store, session: store.getSession(sessionId)!, messages: store.listMessages(sessionId),
    service: defaultContextCompactor, modelClient, keepRecentCount: 0 };
}

it('rebuilds a detached digest from committed plan, task and artifact rows across restart without inference', () => {
  const calls = vi.spyOn(MockModelClient.prototype, 'complete');
  const digest = buildSessionHandoffDigest(store, sessionId);
  expect(digest).toMatchObject({ goal: state.goal, constraints: facts.slice(0, 2), activeBackgroundTaskIds: ['job-4'],
    completedPlanSteps: [state.plan![0]], remainingSteps: [state.plan![1]], evidencePaths: [evidence],
    verifiedModifiedFiles: ['src/old.ts'], unverifiedModifiedFiles: ['src/new.ts'] });
  const copy = buildSessionHandoffDigest(store, sessionId);
  copy.constraints.length = 0;
  store.close();
  open();
  expect(buildSessionHandoffDigest(store, sessionId)).toEqual(digest);
  expect(calls).not.toHaveBeenCalled();
});

it('persists repaired model text and the cursor, with a single summary call', async () => {
  const input = request();
  const calls = vi.spyOn(input.modelClient, 'complete');
  const result = await compactSessionContext(input);
  expect(calls).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ compacted: true, audit: { stage: 2, passed: true, recoveredItems: facts } });
  store.close();
  open();
  const saved = store.getSession(sessionId)!;
  expect(saved.compactedUpToMessageId).toBe('first');
  for (const item of facts) expect(saved.compactedSummary).toContain(item);
  expect(saved.compactedSummary).toBe(result.compacted && result.summary);
});

it('audits what a host actually saves even when its transient messages contain all facts', async () => {
  const result = await compactSessionContext({ ...request(), service: { ...defaultContextCompactor,
    async compact() {
      return { compacted: true, method: 'model', summary: 'short', messages: [{ role: 'user', content: facts.join('\n') }],
        beforeTokens: 1, afterTokens: 1 };
    },
  } });
  expect(result).toMatchObject({ audit: { recoveredItems: facts } });
  for (const item of facts) expect(store.getSession(sessionId)?.compactedSummary).toContain(item);
});

it('rolls back both cursor and summary if readback differs', async () => {
  const input = request();
  const save = store.saveCompaction.bind(store);
  vi.spyOn(store, 'saveCompaction').mockImplementation((id, text, cutoff) => save(id, text + ' corrupt', cutoff));
  await expect(compactSessionContext(input)).rejects.toThrow(/回读/);
  store.close();
  open();
  expect(store.getSession(sessionId)?.compactedSummary).toBeFalsy();
  expect(store.getSession(sessionId)?.compactedUpToMessageId).toBeFalsy();
  expect(input.session.compactedSummary).toBeFalsy();
});
