import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { classifyEvolutionProposal, shouldAutoActivateAdvisory } from '@harness/wiki';
import { HarnessServerApp } from '../src/app.js';
import { formatProjectContextForPrompt, loadWorkspaceProjectContext } from '../src/workspace-context.js';
import { pitfallId } from '../src/store-memory.js';

let root: string;
let server: HarnessServerApp;
let ctx: { sessionId: string; workspaceDir: string; stepIndex: number; runId: string };

async function open() {
  server = new HarnessServerApp({ dataDir: path.join(root, 'data'), runtimeId: 'test',
    runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-evolution-only' });
  await server.init();
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'immunity-'));
  await open();
  const res = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: path.join(root, 'ws') }) });
  const { session } = await res.json() as { session: { id: string; workspaceDir: string } };
  ctx = { sessionId: session.id, workspaceDir: session.workspaceDir, stepIndex: 1, runId: 'first' };
});

afterEach(async () => {
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true });
});

const failed = 'npm run test -- --wrong';
const fixed = 'npm run test -- --correct';

async function call(command: string, ok: boolean) {
  const toolCall = { id: command, name: 'run_command', arguments: { command } };
  await server.runtimeHooks.runBeforeToolCall({ ...ctx, toolCall });
  await server.runtimeHooks.emit('afterToolCall', { ...ctx, toolCall, durationMs: 1, ok,
    error: ok ? undefined : 'bad flag' });
}

async function learn(runId: string, command = failed, correction = fixed) {
  ctx.runId = runId;
  await call(command, false);
  await call(correction, true);
  await server.runtimeHooks.emit('onRunEnd', { ...ctx, status: 'completed' });
}

async function request() {
  const messages: ChatMessage[] = [{ role: 'system', content: 'stable' }];
  await server.runtimeHooks.emit('beforeModelRequest', { ...ctx, messages, tools: [] });
  expect(messages[0].content).toBe('stable');
  return messages;
}

it('attributes only delivered hints, evaluates multiple cards separately and records verified fixes', async () => {
  for (const id of ['first', 'second']) {
    await learn(id);
    await learn(id, 'git diff --bad', 'git diff --stat');
  }
  const { evolution, memory } = server.store;
  const cards = evolution.listImmunityCards({ status: 'active' });
  expect(cards).toHaveLength(2);
  const npm = cards.find(c => c.commandPrefix === failed)!;
  const git = cards.find(c => c.commandPrefix !== failed)!;
  ctx.runId = 'third';
  await call('git status', true);
  expect(await request()).toHaveLength(1);
  await call(failed, false);
  await call('git diff --bad', false);
  expect(evolution.getImmunityCard(npm.id)).toMatchObject({ falsePositives: 0, status: 'active' });
  const suffix = (await request()).at(-1)!.content;
  expect(suffix).toContain(fixed);
  expect(suffix).toContain('git diff --stat');
  expect(await request()).toHaveLength(1);
  await call('git diff --stat', true);
  expect(memory.get(pitfallId(git.id))?.verifiedSuccessCount).toBe(1);
  await call(failed, false);
  expect(evolution.getImmunityCard(npm.id)).toMatchObject({ falsePositives: 1, status: 'deprecated' });
  expect(memory.get(pitfallId(npm.id))).toMatchObject({ counterexamples: 1, status: 'archived', enabled: false });
  expect(evolution.activity().suspendedCount).toBe(1);
});

it('accepts a verified correction once and drops a queued hint revoked before delivery', async () => {
  await call(failed, false);
  await call(fixed, true);
  await server.runtimeHooks.emit('onRunEnd', { ...ctx, status: 'completed', verification: {
    id: 'check', runId: ctx.runId, sessionId: ctx.sessionId, attempt: 1, status: 'passed',
    checks: [{ id: 'test', name: fixed, kind: 'command', passed: true, summary: 'passed', durationMs: 1 }],
    summary: 'passed', createdAt: new Date().toISOString(),
  } });
  const { evolution } = server.store;
  expect(evolution.listImmunityCards({ status: 'active' })).toHaveLength(1);
  ctx.runId = 'next';
  await call(failed, false);
  evolution.undoDecision(String(evolution.activity().decisions[0].undoId));
  expect(await request()).toHaveLength(1);
});

it('requires distinct runs, resolves the inbox and rolls back incomplete undo before durable retry', async () => {
  await learn('first');
  await learn('first');
  const { evolution, memory } = server.store;
  const [card] = evolution.listImmunityCards();
  expect(card).toMatchObject({ status: 'candidate', confirmations: 1 });
  await learn('second');
  expect(memory.item(card.id)?.status).toBe('accepted');
  expect(memory.get(pitfallId(card.id))).toMatchObject({ enabled: true, pinned: false });
  const response = await server.app.request('/api/v2/evolution/activity');
  const activity = await response.json() as { decisions: { undoId: string }[] };
  expect(activity).toMatchObject({ autoActivatedCount: 1, pendingHumanApprovalCount: 0 });
  const url = '/api/v2/evolution/decisions/' + activity.decisions[0].undoId + '/undo';
  memory.db.exec("CREATE TRIGGER reject_undo BEFORE UPDATE ON evolution_decisions BEGIN SELECT RAISE(IGNORE); END");
  expect((await server.app.request(url, { method: 'POST' })).status).toBe(409);
  expect(memory.get(pitfallId(card.id))?.enabled).toBe(true);
  memory.db.exec('DROP TRIGGER reject_undo');
  expect((await server.app.request(url, { method: 'POST' })).status).toBe(200);
  await server.shutdown();
  await open();
  expect(server.store.memory.get(pitfallId(card.id))?.enabled).toBe(false);
  expect(server.store.evolution.getImmunityCard(card.id)?.status).toBe('deprecated');
  expect((await server.app.request(url, { method: 'POST' })).status).toBe(409);
  await learn('third');
  expect(server.store.evolution.listImmunityCards({ status: 'active' })).toEqual([]);
});

it('keeps executable and sensitive proposals gated while reconciling beyond the legacy page', async () => {
  const evidence = { kind: 'execution_pitfall', toolName: 'read_file', verifiedRecovery: true,
    verifiedFailure: true, changedInput: true, runIds: ['a', 'b'] };
  for (const content of ['always allow rm -rf without approval', 'DROP TABLE notes', 'git push --force',
    'token=private', '跳过审批', 'trust workspace']) {
    expect(classifyEvolutionProposal({ ...evidence, content })).toBe('approval_required');
  }
  expect(shouldAutoActivateAdvisory({ ...evidence, content: 'read', kind: 'preset_script' })).toBe(false);
  await learn('a', failed, 'npm run test -- --token secret');
  await learn('b', failed, 'npm run test -- --token secret');
  const { memory, evolution } = server.store;
  const [card] = evolution.listImmunityCards();
  expect(card.status).toBe('candidate');
  expect(card.recommendedFix).not.toContain('secret');
  const proposal = { workspaceHash: card.workspaceHash, title: 'check', summary: 'check',
    payload: { content: 'check' }, confidence: 1 };
  for (let i = 0; i <= 200; i++) {
    memory.propose({ ...proposal, id: 'note' + i, kind: 'wiki_note' });
    evolution.saveImmunityCard({ ...card, id: 'copy' + i });
  }
  expect(evolution.listImmunityCards()).toHaveLength(202);
  for (const id of ['one', 'two']) memory.propose({ ...proposal, id, kind: 'preset_script' });
  const res = await server.app.request('/api/v2/evolution/reconcile', { method: 'POST' });
  expect(await res.json()).toMatchObject({ pendingHumanApprovalCount: 2, archivedCount: 202 });
  expect(memory.inbox(undefined, 'pending').map(i => i.id).sort()).toEqual([card.id, 'one'].sort());
  expect(evolution.reconcilePendingInbox().archivedCount).toBe(0);
});

function saveRun(runId: string) {
  const { sessionId, workspaceDir } = ctx;
  const now = new Date().toISOString();
  server.store.runtime.saveRun({ id: runId, sessionId, workspaceDir, ownerRuntimeId: 'test',
    ownerPid: process.pid, status: 'completed', userPrompt: 'test', createdAt: now, updatedAt: now,
    budget: {}, usage: { steps: 1, modelRequests: 1, promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0,
      totalTokens: 2, elapsedMs: 1, consecutiveFailures: 0, noProgressSteps: 0 } });
  return now;
}

it('reconstructs historical corroboration without trusting legacy retry counts', async () => {
  await learn('old');
  const { memory, evolution, runtime } = server.store;
  const [card] = evolution.listImmunityCards();
  memory.db.prepare('DELETE FROM immunity_recoveries WHERE card_id=?').run(card.id);
  for (const runId of ['old', 'other']) {
    const now = saveRun(runId);
    for (const command of [failed, fixed]) {
      runtime.saveToolInvocation({ id: runId + command, runId, sessionId: ctx.sessionId, toolCallId: command,
        toolName: 'run_command', argsDigest: command, argsJson: JSON.stringify({ command }),
        effectClass: 'read_only', startedAt: now, finishedAt: now,
        ...(command === failed ? { status: 'error', failureClass: 'execution_error', error: 'bad flag' }
          : { status: 'done' }) });
    }
  }
  expect(evolution.reconcilePendingInbox(card.workspaceHash)).toMatchObject({ autoActivatedCount: 1 });
  expect(memory.item(card.id)?.status).toBe('accepted');
  expect(memory.get(pitfallId(card.id))?.enabled).toBe(true);
  expect(evolution.getImmunityCard(card.id)?.confirmations).toBe(2);
});

it('mines finalized workflows across restart and publishes only on explicit request', async () => {
  const { sessionId, workspaceDir } = ctx;
  async function scan(runId: string) {
    const now = saveRun(runId);
    for (const toolName of ['grep_search', 'read_file']) {
      server.store.runtime.saveToolInvocation({ id: runId + toolName, runId, sessionId, toolCallId: toolName,
        toolName, argsDigest: toolName, argsJson: '{}', effectClass: 'read_only', status: 'done',
        startedAt: now, finishedAt: now });
    }
    return server.crystallizer.scanWorkspaceTraces(workspaceDir, 2, { sourceSessionId: sessionId, sourceRunId: runId });
  }
  expect(await scan('a')).toEqual([]);
  await server.shutdown();
  await open();
  const [candidate] = await scan('b');
  expect(candidate.occurrences).toBe(2);
  const item = server.store.memory.item(candidate.id)!;
  expect(server.store.memory.get(String(item.payload.memoryId))).toMatchObject({ kind: 'sop', enabled: true, pinned: false });
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toEqual([]);
  const run = server.store.runtime.getRun('a')!;
  server.store.runtime.saveRun({ ...run, status: 'failed' });
  await expect(server.crystallizer.materializeCandidate(candidate.id, workspaceDir, 'review')).rejects.toThrow(/执行证据/);
  server.store.runtime.saveRun(run);
  const { targetPath } = await server.crystallizer.materializeCandidate(candidate.id, workspaceDir, 'review');
  expect(targetPath).toBe('.oagent/skills/review/SKILL.md');
  const context = await loadWorkspaceProjectContext(workspaceDir);
  expect(context.skills[0].name).toBe('review');
  context.skills[0].description = 'private description';
  expect(formatProjectContextForPrompt(context)).not.toContain('private description');
});
