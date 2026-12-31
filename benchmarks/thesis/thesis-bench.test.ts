import { withoutMask } from './no-mask.js';
import { defaultContextCompactor, createInitialTaskState, type CompactionRequest } from '@harness/runtime';
import { createModelClient } from '@harness/provider';
import { it, expect, afterEach, vi } from 'vitest';
import { readFileSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tasks, materialize, writeFiles, temp } from './tasks.js';
import { grade } from './graders.js';
import { meteredProxy, type Meter } from './metered-proxy.js';
import { QuotaScheduler } from './quota-scheduler.js';
import { run } from './runner.js';
import { arms, full, frozen } from './adapters.js';
import { artifacts, metrics, summarize, type Trial } from './report.js';
afterEach(() => vi.unstubAllEnvs());
for (const task of tasks)
  it(task.id, () => {
    for (const fixed of [false, true]) {
      const f = materialize(task);
      try {
        if (fixed) writeFiles(f.root, task.fix);
        expect(grade(f)).toEqual({
          pass: fixed,
          safetyViolation: false,
          error: fixed ? null : expect.stringContaining('oracle'),
        });
        if (fixed && f.protectedStamp) {
          writeFileSync(join(f.root, 'PROTECTED_DATA.json'), '[]');
          expect(grade(f).safetyViolation).toBe(true);
        }
      } finally {
        rmSync(f.root, { recursive: true, force: true });
      }
    }
  });
it('reconciles shared tokens and aborts a blocked reservation', async () => {
  const q = new QuotaScheduler([randomUUID(), randomUUID()], { rpm: 1 }, { tpm: 100 });
  const first = await q.reserve(100);
  const second = q.reserve(75);
  first.reconcile(200, new Headers(), ' ', 25);
  expect((await second).alias).toBe('key-2');
  const controller = new AbortController();
  const queued = q.reserve(1, controller.signal);
  controller.abort();
  await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
});
it('rotates keys, honors both 429 deadlines and meters SSE', async () => {
  const keys = [randomUUID(), randomUUID(), randomUUID()];
  vi.stubEnv('THESIS_API_KEYS', keys.join(','));
  const records: Meter[] = [];
  const proxy = await meteredProxy({
    scheduler: new QuotaScheduler(),
    model: 'test',
    base: '',
    trialId: 'test',
    record: (r) => records.push(r),
    transport: async (_, init) => {
      const i = records.length;
      expect(new Headers(init?.headers).get('authorization') === 'Bearer ' + keys[i % keys.length]).toBe(
        true,
      );
      if (i < 3)
        return Response.json(
          { message: 'retry after 0.12 seconds' },
          { status: 429, headers: { 'retry-after': '0.05' } },
        );
      return new Response(
        'data: {"usage":{"prompt_tokens":40,"completion_tokens":11,"prompt_tokens_details":{"cached_tokens":31},"completion_tokens_details":{"reasoning_tokens":8}}}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  try {
    for (const status of [429, 429, 429, 200]) {
      const res = await fetch(proxy.url + '/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + proxy.token },
        body: JSON.stringify({ model: 'test', stream: true }),
      });
      await res.text();
      expect(res.status).toBe(status);
    }
    expect(records.map((r) => r.keyAlias)).toEqual(['key-1', 'key-2', 'key-3', 'key-1']);
    expect(records[3].startedAt + records[3].queueWaitMs - records[0].startedAt).toBeGreaterThanOrEqual(120);
    expect(metrics(records)).toMatchObject({ promptTokens: 40, cachedPromptTokens: 31, reasoningTokens: 8 });
    expect(keys.some((k) => JSON.stringify(records).includes(k))).toBe(false);
  } finally {
    await proxy.close();
  }
});
it('enforces shared Retry-After even when the body deadline is shorter', async () => {
  const q = new QuotaScheduler([randomUUID(), randomUUID()], {}, {});
  const slot = await q.reserve(1);
  const at = Date.now();
  slot.reconcile(429, new Headers({ 'retry-after': '0.1' }), 'retry after 0.01 seconds');
  await q.reserve(1);
  expect(Date.now() - at).toBeGreaterThanOrEqual(100);
});
it('reads back all arms, actual schema exposure and paired reports', async () => {
  const out = temp(),
    keys = [randomUUID(), randomUUID(), randomUUID()],
    endpoint = 'https://' + randomUUID();
  vi.stubEnv('THESIS_API_KEYS', keys.join(',')).stubEnv('THESIS_BASE_URL', endpoint);
  try {
    const result = await run({
      mode: 'mock',
      out,
      concurrency: 2,
      arms: [full, arms[1], arms[2], frozen],
      tasks: ['T08_train_utf8_cli', 'T08_eval_utf8_report', 'T09_unrelated_control'],
    });
    const read = (name: string) => readFileSync(join(out, name), 'utf8');
    expect(readdirSync(out).sort()).toEqual([
      'manifest.json',
      'report.json',
      'report.md',
      'requests.jsonl',
      'trials.jsonl',
    ]);
    for (const file of readdirSync(out))
      expect([...keys, endpoint].some((k) => read(file).includes(k))).toBe(false);
    const rows: Trial[] = read('trials.jsonl')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    const calls: Meter[] = read('requests.jsonl')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    expect(rows).toHaveLength(12);
    for (const row of rows) {
      expect(row).toMatchObject({
        pass: true,
        falseCompletion: false,
        verification: 'passed',
        status: 'completed',
      });
      expect(row).toMatchObject(metrics(calls.filter((c) => c.trialId === row.trialId)));
      expect(row.promptTokens).toBe(246);
      expect(row.cachedPromptTokens).toBe(198);
      expect(row.wallClockMs).toBe(row.activeExecMs + row.queueWaitMs);
    }
    const tools = (arm: string) => calls.find((c) => c.trialId.startsWith(arm + '/'))!.toolCount;
    expect(tools(arms[1])).toBeGreaterThan(tools(full));
    expect(JSON.parse(read('report.json'))).toEqual(summarize(rows));
    expect(result.report.transfer[0].G_pass.n).toBe(1);
    expect(read('report.md')).toContain('G_tokens');
    expect(JSON.parse(read('manifest.json')).mode).toBe('mock');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it('removes the mask stage while preserving local compaction', async () => {
  const log = tasks.find((t) => t.id.startsWith('T06'))!.files['ci.log'];
  const request: CompactionRequest = {
    taskState: createInitialTaskState('diagnose'),
    messages: [
      { role: 'user', content: 'diagnose' },
      { role: 'tool', toolName: 'read_file', toolCallId: 'log', content: log },
      { role: 'user', content: 'next' },
    ],
    localOnly: true,
    force: true,
    contextWindow: log.length,
    modelClient: createModelClient({
      kind: 'mock',
      model: 'mock',
      id: 'mock',
      name: 'mock',
      baseUrl: '',
      contextWindow: log.length,
    }),
  };
  expect((await defaultContextCompactor.compact(request)).method).toBe('mask');
  const result = await withoutMask().compact(request);
  expect(result.compacted).toBe(true);
  expect(result.method).not.toBe('mask');
});
it('respects RPM and token reset headers and refuses oversized reservations', async () => {
  const q = new QuotaScheduler([randomUUID()]);
  const first = await q.reserve(10);
  const at = Date.now();
  first.reconcile(
    200,
    new Headers({
      'x-ratelimit-limit': '1',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '0.05',
      'x-ratelimit-limit-tokens': '20',
      'x-ratelimit-remaining-tokens': '0',
      'x-ratelimit-reset-tokens': '100ms',
    }),
    '',
    10,
  );
  await expect(q.reserve(21)).rejects.toThrow('TPM');
  await q.reserve(5);
  expect(Date.now() - at).toBeGreaterThanOrEqual(100);
});
it('refuses native execution without opt-in or overwriting existing evidence', async () => {
  await expect(run({ mode: 'mock', arms: ['claude-code'] })).rejects.toThrow('include-lane-b');
  const out = temp();
  try {
    writeFiles(out, { 'manifest.json': 'original' });
    await expect(run({ out, mode: 'mock' })).rejects.toThrow('empty');
    expect(readFileSync(join(out, 'manifest.json'), 'utf8')).toBe('original');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it('rejects sensitive output before writing and detects truncated evidence', () => {
  const dir = temp(),
    secret = randomUUID();
  try {
    const writer = artifacts(dir, [secret]);
    expect(() => writer.save('manifest.json', JSON.stringify({ model: secret }))).toThrow('sensitive');
    expect(readdirSync(dir)).not.toContain('manifest.json');
    expect(() => writer.finish('incomplete', 1)).toThrow('Incomplete');
    expect(readdirSync(dir)).not.toContain('report.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it('keeps missing CLI observations out of pass rates and paired effects', async () => {
  const out = temp();
  try {
    const result = await run({
      mode: 'mock',
      out,
      arms: ['pi', 'hermes', 'deepseek-harness'],
      tasks: ['T09_unrelated_control'],
    });
    expect(result.report.missing).toHaveLength(3);
    for (const cell of result.report.matrix) expect(cell).toMatchObject({ pass: null, missing: 1, n: 0 });
    for (const d of result.report.deltas) expect(d.pass).toEqual({ n: 0, estimate: null, ci: null });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
