import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { buildSessionHandoffDigest, estimateSessionContextTokens } from '../src/compaction.js';

let server: HarnessServerApp;
const path = '/api/v2/sessions/review';
beforeEach(async () => {
  server = new HarnessServerApp({ dataDir: ':memory:', runtimeId: 'local', runtimeName: 'handoff',
    runtimeKind: 'local', masterSecret: 'test' });
  await server.init();
  const now = new Date().toISOString();
  server.store.saveSession({
    id: 'review', title: 'Review', workspaceDir: process.cwd(), providerId: null, model: null,
    permissionProfile: 'ask_every_time', executionNodeId: 'local', status: 'idle',
    planSteps: [{ id: 'a', title: 'Inspect', status: 'done' }, { id: 'b', title: 'Verify', status: 'pending' }],
    createdAt: now, updatedAt: now,
  });
  server.store.saveMessage({ id: 'first', sessionId: 'review', role: 'user',
    content: 'old transcript', toolCalls: [], createdAt: now });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
});

it('inspects and forks the committed plan without inference or transcript replay', async () => {
  const { store, app } = server;
  const source = store.getSession('review')!;
  const handoff = buildSessionHandoffDigest(store, source.id);
  expect(await (await app.request(path + '/handoff')).json()).toEqual({ handoff });
  const res = await app.request(path + '/handoff-fork', { method: 'POST', body: JSON.stringify({ title: 'Next' }) });
  const result = await res.json() as { session: typeof source; handoff: typeof handoff };
  expect(result.handoff).toEqual(handoff);
  expect(result).toMatchObject({ ok: true, session: { title: 'Next', status: 'idle',
    workspaceDir: source.workspaceDir, permissionProfile: source.permissionProfile, messageCount: 0 } });
  const id = result.session.id;
  expect(id).not.toBe(source.id);
  const fork = store.getSession(id)!;
  expect(fork).toEqual(result.session);
  expect(fork.compactedSummary).toContain('Verify');
  expect(fork.compactedSummary).not.toContain('old transcript');
  expect(fork.compactedUpToMessageId).toBeUndefined();
  expect(store.listMessages(id)).toEqual([]);
  const detail = await (await app.request('/api/v2/sessions/' + id)).json() as {
    contextStats: { estimatedTokens: number };
  };
  expect(detail.contextStats).toMatchObject({ compacted: true, activeMessageCount: 0 });
  expect(detail.contextStats.estimatedTokens).toBeGreaterThan(
    estimateSessionContextTokens({ ...fork, compactedSummary: undefined }, [], undefined, store).estimatedTokens);
  expect(await (await app.request('/api/v2/sessions/' + id + '/handoff')).json()).toEqual({ handoff });
  expect(store.getSession(source.id)).toEqual(source);
});

it('rejects unknown sources and invalid titles without writing', async () => {
  const { app, store } = server;
  expect((await app.request('/api/v2/sessions/missing/handoff')).status).toBe(404);
  expect((await app.request('/api/v2/sessions/missing/handoff-fork', { method: 'POST' })).status).toBe(404);
  expect((await app.request(path + '/handoff-fork', { method: 'POST', body: '{"title":false}' })).status).toBe(400);
  expect(store.listSessions().map(s => s.id)).toEqual(['review']);
});

it('rolls back the insert if the stored summary differs', async () => {
  const { app, store } = server;
  const save = store.createSession.bind(store);
  vi.spyOn(store, 'createSession').mockImplementation(session => save({ ...session, compactedSummary: 'corrupt' }));
  const before = store.listSessions();
  expect((await app.request(path + '/handoff-fork', { method: 'POST' })).status).toBe(500);
  expect(store.listSessions()).toEqual(before);
});
