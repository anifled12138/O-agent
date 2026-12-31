import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { workspaceCAS } from '@harness/dag';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { parseCli } from '../src/cli/args.js';
import { doctor } from '../src/cli/doctor.js';
import { HarnessStore } from '../src/store.js';

let dataDir: string;
let hash: string;
let temp: string;
const object = Buffer.from('committed');
const staging = Buffer.from('partial');
const clean = { objectCount: 1, totalBytes: object.length, orphanTempCount: 0, orphanTempBytes: 0 };
const initial = { ...clean, orphanTempCount: 1, orphanTempBytes: staging.length };
const pruned = { removedCount: 1, freedBytes: staging.length };

async function stage(stale: boolean) {
  await writeFile(temp, staging);
  if (stale) await utimes(temp, new Date(0), new Date(0));
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'v16-cas-'));
  vi.stubEnv('O_AGENT_CAS_DIR', path.join(dataDir, 'cas'));
  const cas = workspaceCAS();
  hash = await cas.put(object);
  // Match the CAS two-character shard and UUID staging suffix.
  temp = path.join(cas.dir, hash.slice(0, 2), hash + '.' + randomUUID());
  await stage(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

async function checkStore(hasTemp: boolean) {
  expect(await workspaceCAS().get(hash)).toEqual(object);
  if (hasTemp) expect(await readFile(temp)).toEqual(staging);
  else await expect(readFile(temp)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await workspaceCAS().stats()).toEqual(hasTemp ? initial : clean);
}

it('reads exact CAS stats, validates cleanup and returns the observed store after pruning', async () => {
  const server = new HarnessServerApp({ dataDir, runtimeId: 'cas', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-only' });
  await server.init({ readOnly: true });
  try {
    const get = await server.app.request('/api/v2/ops/cas-stats');
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ stats: initial });
    await checkStore(true);
    const post = (body?: string) => server.app.request('/api/v2/ops/cas/prune-temps', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    for (const minAgeMs of [-1, 'abc', NaN, false, '0']) {
      expect((await post(JSON.stringify({ minAgeMs }))).status).toBe(400);
    }
    // JSON.stringify converts NaN to null. Exercise malformed and overflowing literals too.
    expect((await post('{"minAgeMs":NaN}')).status).toBe(400);
    expect((await post('{"minAgeMs":1e999}')).status).toBe(400);
    await checkStore(true);
    const result = await post('{"minAgeMs":0}');
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true, ...pruned, stats: clean });
    await checkStore(false);
    await stage(false);
    expect(await (await post()).json()).toEqual({ ok: true, removedCount: 0, freedBytes: 0, stats: initial });
    await checkStore(true);
  } finally {
    await server.shutdown();
  }
});

it('keeps doctor read-only by default and reports verified cleanup in JSON and text', async () => {
  const file = path.join(dataDir, 'harness.db');
  new HarnessStore(file).close();
  const before = await readFile(file);
  async function run(json: boolean, prune = false, age?: string, exit = 0) {
    const args = parseCli(json ? ['doctor', '--json'] : ['doctor']);
    const flags = { ...args.flags, 'prune-cas-temps': prune, 'min-age-ms': age };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(await doctor(dataDir, { ...args, flags })).toBe(exit);
      const output = json ? write.mock.calls.map(([chunk]) => chunk).join('') : log.mock.calls.flat().join('\n');
      expect(output).not.toContain(String.fromCodePoint(0xb7));
      return output;
    } finally {
      write.mockRestore();
      log.mockRestore();
    }
  }
  const text = await run(false);
  expect(text).toContain('CAS store: 1 object (9 B), 1 orphan temp (7 B)');
  expect(text).not.toContain('Pruned CAS');
  const report = JSON.parse(await run(true));
  expect(report.casStats).toEqual(initial);
  expect(report).not.toHaveProperty('casPruned');
  expect(await readFile(file)).toEqual(before);
  for (const age of ['-1', 'abc', 'Infinity']) {
    expect(JSON.parse(await run(true, true, age, 1))).toMatchObject({ ok: false, error: expect.stringContaining('min-age-ms') });
  }
  await checkStore(true);
  expect(JSON.parse(await run(true, true))).toMatchObject({ ok: true, casPruned: pruned, casStats: clean });
  await checkStore(false);
  await stage(true);
  const result = await run(false, true, '0');
  expect(result).toContain('Pruned CAS orphan temps: 1 removed (7 bytes freed)');
  expect(result).toContain('CAS store: 1 object (9 B), 0 orphan temps (0 B)');
  await checkStore(false);

  await stage(true);
  vi.spyOn(workspaceCAS(), 'stats').mockResolvedValueOnce(initial).mockRejectedValueOnce(Error('CAS readback failed'));
  const failed = JSON.parse(await run(true, true, undefined, 1));
  expect(failed).toMatchObject({ ok: false, error: 'CAS readback failed' });
  expect(failed).not.toHaveProperty('casStats');
  expect(failed).not.toHaveProperty('casPruned');
  await checkStore(false);
});
