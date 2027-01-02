import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MockModelClient } from '@harness/provider';
import { expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { parseCli } from '../src/cli/args.js';
import { doctor } from '../src/cli/doctor.js';
import { runContexts } from '../src/plugins/meta-tools.js';
import { HarnessStore, type ChatSession } from '../src/store.js';

it('reports WAL storage, stale runs and promises in both doctor modes without writing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'v14-doctor-'));
  const file = path.join(dir, 'harness.db');
  const store = new HarnessStore(file);
  try {
    const db = store.getRawDb();
    const child = spawnSync(process.execPath, ['-e', '']);
    expect(child.status).toBe(0);
    const run = db.prepare(`INSERT INTO runs (id, session_id, status, budget_json, usage_json,
      owner_runtime_id, owner_pid, workspace_dir, user_prompt, created_at, updated_at)
      VALUES (?, 'session', 'running', '{}', '{}', 'local', ?, ?, 'test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
    run.run('live', process.pid, dir);
    run.run('dead', child.pid, dir);
    const promise = db.prepare(`INSERT INTO goal_promises (id, session_id, goal_summary, check_kind,
      check_target, status, created_at, updated_at)
      VALUES (?, 'session', 'test', 'file_exists', 'test.txt', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
    for (const [id, status] of ['active', 'healthy', 'healthy', 'degraded'].entries()) promise.run(String(id), status);
    const database = readFileSync(file);
    const wal = readFileSync(file + '-wal');
    const assertUnchanged = () => {
      expect(readFileSync(file).equals(database)).toBe(true);
      expect(readFileSync(file + '-wal').equals(wal)).toBe(true);
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await doctor(dir, parseCli(['doctor']))).toBe(0);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toMatch(/SQLite storage: WAL \([\d.]+ (?:B|KB|MB), \d+ pages\)/);
      expect(output).toContain('Active runs: 2 (1 stale)');
      expect(output).toContain('Goal promises: 1 active, 2 healthy, 1 degraded');
      expect(output).not.toContain(String.fromCodePoint(0xb7));
    } finally {
      log.mockRestore();
    }
    assertUnchanged();
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(await doctor(dir, parseCli(['doctor', '--json']))).toBe(0);
      expect(JSON.parse(write.mock.calls.map(([chunk]) => chunk).join(''))).toMatchObject({
        ok: true, v5: {
          storage: { journalMode: 'wal', walActive: true, pageCount: db.prepare('PRAGMA page_count').get()!.page_count },
          activeRuns: { total: 2, staleCount: 1, staleRunIds: ['dead'] },
          goalPromises: { active: 1, healthy: 2, degraded: 1 },
        },
      });
    } finally {
      write.mockRestore();
    }
    assertUnchanged();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('persists plan defaults and partial edits, preserving checkpoints and rejecting invalid batches', async ({ onTestFinished }) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'v14-plan-'));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = new HarnessServerApp({ dataDir, runtimeId: 'plan', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-only' });
  await server.init({ readOnly: true });
  const { store, kernel } = server;
  const response = await server.app.request('/api/v2/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  const { session } = await response.json() as { session: ChatSession };
  const release = runContexts(kernel).bind('run', {
    session, store, kernel, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    interactionBroker: server.interactionBroker, modelClient: new MockModelClient(() => { throw Error('unexpected model call'); }),
    userContent: 'plan', signal: new AbortController().signal, emit: vi.fn(), priorMessages: [], excluded: new Set(),
    subagentExtraUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 },
  });
  const lease = kernel.acquireLease();
  const update = (steps: unknown) => lease.invoke('update_plan', { steps }, {
    taskId: session.id, sessionId: session.id, runId: 'run', nodeId: 'plan',
    runtimeId: 'plan', workspaceDir: session.workspaceDir, toolCallId: 'update',
  });
  const read = () => store.getSession(session.id)!.planSteps;
  try {
    await update([{ id: 'a', title: 'Build' }, { id: 'b', title: 'Test', goal: 'Verify', dependsOn: ['a'] }]);
    expect(read().map(step => step.status)).toEqual(['pending', 'pending']);
    const checkpoint = vi.spyOn(store, 'saveCheckpoint');
    const save = vi.spyOn(store, 'updateSessionPlanSteps').mockImplementationOnce(() => { throw Error('write failed'); });
    try {
      await expect(update([{ id: 'b', status: 'done' }])).rejects.toThrow('write failed');
      expect(store.getCheckpoint(checkpoint.mock.calls[0][0].id)).toBeFalsy();
      expect(read()[1].status).toBe('pending');
      expect(session.planSteps).toEqual(read());
    } finally {
      save.mockRestore();
      checkpoint.mockRestore();
    }
    await update([{ id: 'b', summary: 'Checked' }]);
    await update([{ id: 'b', status: 'done' }]);
    const checkpointId = read()[1].checkpointId!;
    expect(store.getCheckpoint(checkpointId)?.sessionId).toBe(session.id);
    const done = { id: 'b', title: 'Test', goal: 'Verify', dependsOn: ['a'], status: 'done', checkpointId };
    expect(read()[1]).toMatchObject({ ...done, summary: 'Checked' });
    await update([{ id: 'b', summary: 'Passed' }]);
    expect(read()).toMatchObject([{ id: 'a' }, { ...done, summary: 'Passed' }]);
    await update([{ id: 'b', title: 'Tests', status: 'done' }]);
    const before = read();
    expect(before).toMatchObject([{ ...done, title: 'Tests', summary: 'Passed' }]);
    await expect(update([])).rejects.toThrow(/steps/);
    await expect(update('bad')).rejects.toThrow(/steps.*array/);
    await expect(update([{ id: 'b', summary: 'lost' }, { id: 'c', title: 'Bad', status: 'completed' }]))
      .rejects.toThrow(/status.*pending.*in_progress.*done.*failed/);
    await expect(update([{ id: 'c' }])).rejects.toThrow(/title/);
    expect(read()).toEqual(before);
    expect(session.planSteps).toEqual(before);
  } finally {
    release();
    await lease.release();
    await server.shutdown();
  }
  const reopened = new HarnessStore(path.join(dataDir, 'harness.db'));
  try {
    expect(reopened.getSession(session.id)?.planSteps).toEqual(session.planSteps);
  } finally {
    reopened.close();
  }
});
