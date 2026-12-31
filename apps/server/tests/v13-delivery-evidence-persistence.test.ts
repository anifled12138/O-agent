import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInitialBudgetUsage, type DeliveryEvidence } from '@harness/runtime';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { HarnessStore, type ChatSession } from '../src/store.js';

let dataDir: string;
let server: HarnessServerApp | undefined;

beforeEach(() => {
  dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'v13-evidence-')));
});

async function stop() {
  await server?.shutdown();
  server = undefined;
}

afterEach(async () => {
  await stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function open() {
  server = new HarnessServerApp({
    dataDir, runtimeId: 'local', runtimeName: 'V13', runtimeKind: 'local', masterSecret: 'test',
  });
  await server.init();
  return server;
}

const deliveryEvidence: DeliveryEvidence = {
  honestStatus: 'partially_verified',
  unverifiedFiles: ['src/main.ts'],
  suggestedVerificationCommands: [{
    kind: 'typecheck', command: 'npm run typecheck', sourceFile: 'package.json',
    reason: 'TypeScript source changed', safeReadOnly: true,
  }],
  verifiedAssertions: [{ kind: 'file_exists', target: 'src/main.ts', ok: true }],
  failedAssertions: [{ kind: 'json_valid', target: 'config.json', detail: 'Invalid JSON' }],
};

async function seed() {
  const { app, store } = await open();
  const response = await app.request('/api/v2/sessions', { method: 'POST' });
  const { session } = await response.json() as { session: ChatSession };
  const { id: sessionId, workspaceDir, createdAt } = session;
  const message = { id: 'reply', sessionId, role: 'assistant' as const, content: 'Edited source', toolCalls: [], createdAt };
  store.saveMessage(message);
  const run = {
    id: 'run', sessionId, status: 'completed' as const, finalMessageId: message.id, userPrompt: 'Edit source',
    ownerRuntimeId: 'local', ownerPid: process.pid, workspaceDir, createdAt, updatedAt: createdAt,
    budget: {}, usage: createInitialBudgetUsage(),
  };
  store.runtime.saveRun(run);
  const report = {
    id: 'report', runId: run.id, sessionId, attempt: 2, status: 'failed' as const,
    checks: [], summary: 'Check config', createdAt,
  };
  store.runtime.saveVerification({ ...report, deliveryEvidence });
  return { app, store, message, run, report };
}

async function history(app: HarnessServerApp['app'], sessionId: string) {
  const response = await app.request('/api/v2/sessions/' + sessionId);
  expect(response.status).toBe(200);
  return (await response.json() as { messages: unknown[] }).messages;
}

it('restores exact delivery evidence from disk in both run history and the session API', async () => {
  const { message, report } = await seed();
  await stop();
  const { app, store } = await open();
  const verification = { ...report, deliveryEvidence };
  expect(store.runtime.listVerificationsByRun(report.runId)).toStrictEqual([verification]);
  expect(await history(app, report.sessionId)).toMatchObject([{ ...message, verification }]);
});

it('upgrades a legacy database repeatedly without adding evidence to old reports', () => {
  const path = join(dataDir, 'harness.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE verification_results (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, session_id TEXT NOT NULL,
        attempt INTEGER NOT NULL, status TEXT NOT NULL, checks_json TEXT NOT NULL,
        summary TEXT NOT NULL, created_at TEXT NOT NULL
      );
      INSERT INTO verification_results VALUES ('old', 'run', 'session', 1, 'passed', '[]', 'Legacy', '2025-01-01');
    `);
  } finally {
    db.close();
  }
  const legacy = {
    id: 'old', runId: 'run', sessionId: 'session', attempt: 1, status: 'passed' as const,
    checks: [], summary: 'Legacy', createdAt: '2025-01-01',
  };
  const store = new HarnessStore(path);
  const next = { ...legacy, id: 'next', attempt: 2, deliveryEvidence };
  try {
    expect(store.runtime.listVerificationsByRun('run')).toStrictEqual([legacy]);
    store.runtime.saveVerification(next);
  } finally {
    store.close();
  }
  const reopened = new HarnessStore(path);
  try {
    expect(reopened.runtime.listVerificationsByRun('run')).toStrictEqual([legacy, next]);
  } finally {
    reopened.close();
  }
});

it('omits corrupt evidence while preserving the message and verification report', async () => {
  const { app, store, message, report } = await seed();
  const db = new DatabaseSync(join(dataDir, 'harness.db'));
  try {
    db.prepare('UPDATE verification_results SET delivery_evidence_json = ? WHERE id = ?').run('{', report.id);
  } finally {
    db.close();
  }
  expect(store.runtime.listVerificationsByRun(report.runId)).toStrictEqual([report]);
  const messages = await history(app, report.sessionId);
  expect(messages).toMatchObject([{ ...message, verification: report }]);
  expect(messages[0]).not.toHaveProperty('verification.deliveryEvidence');
});

it('selects the highest attempt of the newest linked run and only hydrates assistant replies', async () => {
  const { app, store, run, report, message } = await seed();
  const user = { ...message, id: 'prompt', role: 'user' as const };
  const plain = { ...message, id: 'plain' };
  store.saveMessage(user);
  store.saveMessage(plain);
  store.runtime.saveVerification({ ...report, id: 'first', attempt: 1 });
  store.runtime.saveRun({ ...run, id: 'old', createdAt: '2020-01-01T00:00:00.000Z' });
  store.runtime.saveVerification({ ...report, id: 'older', runId: 'old', attempt: 3 });
  store.runtime.saveRun({ ...run, id: 'user-run', finalMessageId: user.id });
  store.runtime.saveVerification({ ...report, id: 'user-report', runId: 'user-run' });
  const expected = store.listMessages(run.sessionId).map(row =>
    row.id === message.id ? { ...row, verification: { ...report, deliveryEvidence } } : row);
  expect(await history(app, run.sessionId)).toEqual(expected);
});
