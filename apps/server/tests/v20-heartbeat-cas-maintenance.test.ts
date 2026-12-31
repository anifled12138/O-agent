import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceCAS } from '@harness/dag';
import type { ModelClient } from '@harness/provider';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { HeartbeatEngine } from '../src/heartbeat.js';

let dir: string;
let server: HarnessServerApp;
const bytes = Buffer.from('committed snapshot');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'heartbeat-cas-'));
  vi.stubEnv('O_AGENT_CAS_DIR', join(dir, 'cas'));
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'heartbeat-cas' });
  await server.init();
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await server?.shutdown();
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

function setup(autoConsolidateMemory: boolean) {
  const complete = vi.fn<ModelClient['complete']>().mockResolvedValue({
    content: 'HEARTBEAT_OK', toolCalls: [], finishReason: 'stop', latencyMs: 0, model: 'mock',
    usage: { totalTokens: 2, promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 },
  });
  const notify = vi.fn();
  const heartbeat = new HeartbeatEngine({ store: server.store, dataDir: dir, notify,
    resolveModelClient: () => ({ complete,
      config: { id: 'test', name: 'test', kind: 'mock', baseUrl: '', model: 'test', contextWindow: Infinity } }),
  });
  heartbeat.saveConfig({ autoConsolidateMemory });
  return { heartbeat, complete, notify };
}

async function seedStaleTemp() {
  const cas = workspaceCAS();
  const hash = await cas.put(bytes);
  // CAS shards objects by the first two hex digits of their digest.
  const object = join(cas.dir, hash.slice(0, 2), hash);
  const stale = object + '.' + randomUUID();
  await writeFile(stale, 'abandoned');
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(stale, old, old);
  return { hash, object, stale };
}

it('silently reclaims only stale staging files and keeps committed bytes readable', async () => {
  const { heartbeat, complete, notify } = setup(true);
  const { hash, object, stale } = await seedStaleTemp();
  const fresh = object + '.' + randomUUID();
  await writeFile(fresh, 'in progress');
  const before = await stat(fresh);
  const prune = vi.spyOn(workspaceCAS(), 'pruneOrphanTemps');

  const run = await heartbeat.runNow({ manual: true });

  expect(prune).toHaveBeenCalledExactlyOnceWith(3_600_000);
  await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await stat(fresh)).mtimeMs).toBe(before.mtimeMs);
  expect(await readFile(fresh, 'utf8')).toBe('in progress');
  expect(await workspaceCAS().get(hash)).toEqual(bytes);
  expect(run).toMatchObject({ outcome: 'ok_skipped', suppressed: true, tokensUsed: 0, error: null });
  expect(run.summary).toContain('清理孤儿缓存 1');
  expect(complete).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it('leaves stale staging files untouched when automatic consolidation is disabled', async () => {
  const { heartbeat } = setup(false);
  const { stale } = await seedStaleTemp();
  const before = await stat(stale);
  const prune = vi.spyOn(workspaceCAS(), 'pruneOrphanTemps');

  const run = await heartbeat.runNow({ manual: true });

  expect(run.outcome).toBe('ok_skipped');
  expect(prune).not.toHaveBeenCalled();
  expect((await stat(stale)).mtimeMs).toBe(before.mtimeMs);
  expect(await readFile(stale, 'utf8')).toBe('abandoned');
});

it('records a cleanup failure while still checking the checklist and verifying promises', async () => {
  const { heartbeat, complete, notify } = setup(true);
  const response = await server.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: dir }) });
  const { session } = await response.json() as { session: { id: string } };
  await writeFile(join(dir, 'ready.txt'), 'ready');
  const { id } = server.store.ops.registerPromise({ sessionId: session.id, goalSummary: 'check file',
    checkKind: 'file_exists', checkTarget: 'ready.txt', expectedValue: null, undoHint: null });
  heartbeat.saveChecklist('检查任务');
  vi.spyOn(workspaceCAS(), 'pruneOrphanTemps').mockRejectedValueOnce(new Error('disk busy'));

  const run = await heartbeat.runNow({ manual: true });

  expect(run.error).toContain('缓存清理失败 disk busy');
  expect(heartbeat.status().runs[0]).toEqual(run);
  expect(complete).toHaveBeenCalledOnce();
  expect(server.store.ops.getPromise(id)?.status).toBe('healthy');
  expect(notify).not.toHaveBeenCalled();
});
