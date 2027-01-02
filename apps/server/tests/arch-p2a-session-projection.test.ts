import type { ModelOption } from '@harness/protocol';
import { sha256Hex, type ChatSession, type PlanStep, type ProviderItem, type StoredMessage } from '@harness/protocol';
import type { ModelOption as ProviderModel } from '@harness/provider';
import { MockModelClient, type CompletionRequest } from '@harness/provider';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, expectTypeOf, it } from 'vitest';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { HarnessStore, type ChatSession as ServerSession } from '../src/store.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'p2a-projection-'));
  const db = path.join(dir, 'sessions.sqlite');
  const store = new HarnessStore(db);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => store.close());
  const session: ChatSession = { id: 'session', title: 'new', providerId: null, model: null,
    executionNodeId: 'local', workspaceDir: dir, permissionProfile: 'ask_every_time', status: 'idle',
    planSteps: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  store.createSession(session);
  return { store, session, db };
}

it('projects stale turn status without replacing independently persisted fields, including after reopen', () => {
  const { store, session, db } = fixture();
  const other = new HarnessStore(db);
  try {
    other.updateSessionSettings(session.id, { providerId: 'provider', model: 'edited-model', permissionProfile: 'full_auto', compressAt: 75 });
    other.updateSessionTitle(session.id, 'renamed');
    const plan: PlanStep[] = [{ id: 'step', title: 'edited plan', status: 'pending' }];
    other.updateSessionPlanSteps(session.id, plan);
    other.updateSessionBranch(session.id, 'branch');
    const manifest = { files: {}, captureStatus: 'complete' as const, skipped: [], workspaceTreeHash: 'tree' };
    other.updateSessionWorkspace(session.id, { lastWorkspaceManifest: manifest });
    other.saveMessage({ id: 'cutoff', sessionId: session.id, role: 'user', content: 'input', toolCalls: [], createdAt: session.createdAt });
    other.saveCompaction(session.id, 'persisted summary', 'cutoff');
    for (const status of ['running', 'waiting_approval', 'waiting_user', 'verifying', 'idle'] as const) {
      store.saveRunSession({ ...session, status }, true);
      expect(other.getSession(session.id)).toMatchObject({ title: 'renamed', model: 'edited-model', providerId: 'provider',
        permissionProfile: 'full_auto', compressAt: 75, status, planSteps: plan, activeBranchId: 'branch',
        compactedSummary: 'persisted summary', compactedUpToMessageId: 'cutoff', lastWorkspaceManifest: manifest });
    }
  } finally { other.close(); }
  const saved = store.getSession(session.id);
  store.close();
  cleanups.pop();
  const reopened = new HarnessStore(db);
  try { expect(reopened.getSession(session.id)).toEqual(saved); }
  finally { reopened.close(); }
});

it('rejects missing sessions and duplicate creation, and rolls back a failed multi-field operation', () => {
  const { store, session } = fixture();
  const before = store.getSession(session.id);
  expect(() => store.createSession({ ...session, title: 'duplicate' })).toThrow();
  expect(() => store.updateSessionStatus('missing', 'idle')).toThrow();
  expect(() => store.withSessionWrite(() => {
    store.updateSessionTitle(session.id, 'must roll back');
    store.updateSessionSettings(session.id, { model: 'must roll back' });
    store.saveCompaction(session.id, 'bad boundary', 'missing-message');
  })).toThrow();
  expect(store.getSession(session.id)).toEqual(before);
});

it('keeps a concurrent HTTP PATCH through a real turn and final persisted response', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p2a-http-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server = new HarnessServerApp({ dataDir: dir, runtimeId: 'local', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'p2a-test-secret' });
  await server.init();
  cleanups.push(() => server.shutdown());
  const created = await server.app.request('/api/v2/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const { session } = await created.json() as { session: ChatSession };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  class PausedClient extends MockModelClient {
    override async complete(request: CompletionRequest) {
      entered();
      await gate;
      return super.complete(request);
    }
  }
  const client = new PausedClient(() => ({ content: 'response', toolCalls: [], finishReason: 'stop',
    model: 'test', latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } }));
  const turn = runRealAgentTurn({ session, userContent: 'hello', modelClient: client,
    kernel: server.kernel, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    store: server.store, signal: new AbortController().signal, emit: () => {} });
  await started;
  try {
    const response = await server.app.request(`/api/v2/sessions/${session.id}`, { method: 'PATCH',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'edited during turn', model: 'next-model', permissionProfile: 'full_auto' }) });
    expect(response.status).toBe(200);
  } finally { release(); await turn; }
  const response = await server.app.request(`/api/v2/sessions/${session.id}`);
  const result = await response.json() as { session: ChatSession; messages: StoredMessage[] };
  expect(result.session).toMatchObject({ title: 'edited during turn', model: 'next-model', permissionProfile: 'full_auto', status: 'idle' });
  expect(result.messages.some(message => message.role === 'assistant' && message.content.includes('response'))).toBe(true);
  expect(server.store.getSession(session.id)).toEqual(result.session);
});

it('shares exact DTO contracts and bundles the complete protocol entry for browsers', async () => {
  expectTypeOf<ServerSession>().toEqualTypeOf<ChatSession>();
  expectTypeOf<ProviderModel>().toEqualTypeOf<ModelOption>();
  const web = readFileSync(path.resolve(import.meta.dirname, '../../web/src/api.ts'), 'utf8');
  expect(web).toContain("from '../../../packages/protocol/src/api/workbench.js'");
  expect(web).not.toMatch(/export (?:interface|type) (?:ChatSession|PlanStep|ToolCallTrace|ModelOption|ProviderItem)\b/);
  expectTypeOf<ReturnType<HarnessStore['listProviders']>[number]>().toExtend<ProviderItem>();
  const root = path.resolve(import.meta.dirname, '../../../packages/protocol/src');
  function scan(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.name.endsWith('.ts')) expect(readFileSync(file, 'utf8')).not.toMatch(/(?:from\s*|import\s*\()['"]node:/);
    }
  }
  scan(root);
  const bundle = await build({ entryPoints: [path.join(root, 'index.ts')], bundle: true, platform: 'browser', format: 'esm', write: false });
  expect(bundle.outputFiles.length).toBe(1);
  for (const input of ['', 'hello', '中文', new Uint8Array([0, 255, 127])]) {
    expect(sha256Hex(input)).toBe(createHash('sha256').update(input).digest('hex'));
  }
});

it('never auto-renames a user-owned placeholder title, even across restart', () => {
  const { store, session, db } = fixture();
  store.updateSessionTitle(session.id, '新对话');
  store.close();
  cleanups.pop();
  const reopened = new HarnessStore(db);
  try {
    reopened.saveRunSession({ ...session, title: 'delayed first message', status: 'running' }, true);
    expect(reopened.getSession(session.id)?.title).toBe('新对话');
  } finally { reopened.close(); }
});

it('keeps whole-session replacement out of production callers', () => {
  const root = path.resolve(import.meta.dirname, '../src');
  function scan(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.name.endsWith('.ts') && !['store.ts', 'store-sessions.ts'].includes(entry.name)) {
        expect(readFileSync(file, 'utf8'), file).not.toMatch(/\.saveSession\s*\(/);
      }
    }
  }
  scan(root);
});
