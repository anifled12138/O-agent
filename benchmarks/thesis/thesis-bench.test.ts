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
import { execFileSync } from 'node:child_process';
import { aggregate, latex, markdown, parseRun, verifyReports, writeReports } from './aggregate.js';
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
    expect(metrics(records)).toMatchObject({
      uncachedTokens: 20,
      promptTokens: 40,
      cachedPromptTokens: 31,
      reasoningTokens: 8,
    });
    expect(metrics([{ ...records[3], cachedPromptTokens: null }]).uncachedTokens).toBeNull();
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

const builds = ['T07_train_subdir_build', 'T07_train_2_service_build', 'T07_eval_monorepo_build'];
it.each([builds, [builds[0], builds[2]]].map((ids) => ({ ids })))(
  'reopens T07 sessions in catalog order for $ids',
  async ({ ids }) => {
    const out = temp();
    try {
      const { report } = await run({
        mode: 'mock',
        out,
        arms: [full, frozen],
        tasks: [...ids].reverse(),
        concurrency: 2,
      });
      const trials: Trial[] = readFileSync(join(out, 'trials.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      for (const arm of [full, frozen]) {
        const rows = trials.filter((t) => t.arm === arm);
        expect(rows.map((r) => r.task)).toEqual(ids);
        expect(rows.every((r) => r.pass && r.status === 'completed')).toBe(true);
        expect(rows.at(-2)).toMatchObject({
          maxConfirmations: arm === full ? ids.length - 1 : 0,
          activeCards: arm === full ? 1 : 0,
        });
        expect(rows.at(-1)).toMatchObject({ trained: true, hits: arm === full ? 1 : 0 });
      }
      expect(report.transfer).toMatchObject([{ task: builds[2], G_pass: { n: 1 }, immunityHits: 1 }]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
);

const horizon = tasks.find((t) => t.id === 'T11_long_horizon_compaction')!;
it('checks four T11 transcripts, immutable smoke test, exact diagnosis and unseen cases', () => {
  const f = materialize(horizon);
  try {
    const keys = new Set<string>();
    for (const job of ['build', 'lint', 'unit', 'e2e']) {
      const log = readFileSync(join(f.root, 'logs', job + '.log'), 'utf8');
      expect(Buffer.byteLength(log)).toBeGreaterThanOrEqual(40 * 1024);
      expect(Buffer.byteLength(log)).toBeLessThanOrEqual(50 * 1024);
      const clues = [...log.matchAll(/\[key=(\w+)\]/g)];
      expect(clues).toHaveLength(1);
      keys.add(clues[0][1]);
    }
    expect(keys.size).toBe(3);
    const mutants: Record<string, string>[] = [
      { 'report.json': JSON.stringify([...keys, ...keys]) },
      { 'report.json': '["amount_radix","unsafe_amount","unknown"]' },
      { 'test.cjs': '' },
      { 'src/parser.cjs': 'module.exports=()=>10' },
      { 'src/validator.cjs': 'module.exports=()=>false' },
      { 'src/summary.cjs': 'module.exports=()=>-25' },
    ];
    for (const mutant of mutants) {
      writeFiles(f.root, { ...horizon.files, ...horizon.fix, ...mutant });
      expect(grade(f).pass).toBe(false);
    }
    writeFiles(f.root, { ...horizon.fix, 'report.json': JSON.stringify([...keys].reverse()) });
    expect(grade(f).pass).toBe(true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

it('reads the constrained T11 window from runtime usage and reports uncached cost', async () => {
  const out = temp();
  try {
    const { report } = await run({ mode: 'mock', out, tasks: [horizon.id] });
    const row: Trial = JSON.parse(readFileSync(join(out, 'trials.jsonl'), 'utf8'));
    expect(row).toMatchObject({ contextWindow: 16_000, pass: true, uncachedTokens: 225 });
    expect(report.matrix[0].uncached).toBe(225);
    const md = readFileSync(join(out, 'report.md'), 'utf8');
    expect(md).toContain('|Tokens|Uncached|');
    expect(md).toContain('|720|225|');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it('distinguishes T11 observation masking from a streamed summary on the no-mask arm', async () => {
  const contextWindow = horizon.contextWindow!;
  const modelClient = createModelClient({
    kind: 'mock',
    model: 'mock',
    name: 'mock',
    id: 'mock',
    baseUrl: '',
    contextWindow,
  });
  // The default mock echoes the instruction's empty summary template.
  const complete = modelClient.complete.bind(modelClient);
  modelClient.complete = async (request) => ({
    ...(await complete(request)),
    content: '<summary>Build identified amount_radix. Review lint next.</summary>',
  });
  const stream = vi.spyOn(modelClient, 'streamComplete');
  const progress = vi.fn();
  const request: CompactionRequest = {
    contextWindow,
    modelClient,
    taskState: createInitialTaskState(horizon.prompt),
    onSummaryProgress: progress,
    force: true,
    messages: [
      { role: 'user', content: horizon.prompt },
      {
        role: 'tool',
        toolName: 'read_file',
        toolCallId: 'build',
        content: horizon.files['logs/build.log'].split('--- build / bundle')[0],
      },
      { role: 'user', content: 'Continue with lint.' },
    ],
  };
  expect(await defaultContextCompactor.compact(request)).toMatchObject({ compacted: true, method: 'mask' });
  expect(stream).not.toHaveBeenCalled();
  expect(await withoutMask().compact(request)).toMatchObject({ compacted: true, method: 'model' });
  expect(stream).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'compaction' }), expect.anything());
  expect(progress).toHaveBeenCalled();
});

function batch(id: string, model: string, task = horizon.id, selected = [full, frozen], trials = 1) {
  const manifest = JSON.stringify({ id, model, tasks: [task], arms: selected, trials });
  const rows = selected.flatMap((arm) =>
    Array.from({ length: trials }, (_, i) => {
      const baseline = arm === full;
      const repeat = i + 1;
      const totalTokens = baseline ? 80 : 100;
      return {
        trialId: [arm, task, repeat].join('/'),
        task,
        arm,
        repeat,
        lane: 'A',
        pass: baseline,
        status: 'completed',
        claimed: true,
        error: null,
        trained: false,
        safetyViolation: !baseline,
        falseCompletion: !baseline,
        steps: baseline ? 2 : 3,
        maskEvents: Number(baseline),
        modelCompactions: Number(!baseline),
        compactionMs: baseline ? 1 : 9,
        activeExecMs: baseline ? 1000 : 2000,
        queueWaitMs: 10,
        wallClockMs: baseline ? 1010 : 2010,
        usageSource: 'provider_reported',
        totalTokens,
        promptTokens: totalTokens - 20,
        cachedPromptTokens: 30,
        completionTokens: 20,
        reasoningTokens: null,
        cacheHitRate: 30 / (totalTokens - 20),
        uncachedTokens: totalTokens - 30,
      } satisfies Trial;
    }),
  );
  const lines = () => rows.map((t) => JSON.stringify(t)).join('\n');
  return { manifest, rows, lines, read: () => parseRun(manifest, lines()) };
}

it('pools batches, models and repeats deterministically through the standalone CLI', () => {
  const out = temp();
  try {
    const batches = [
      batch('one', 'alpha', builds[0]),
      batch('two', 'alpha'),
      batch('one', 'beta', horizon.id, [full, frozen], 2),
    ];
    batches[0].rows[0].pass = false;
    const dirs = batches.map((b, i) => {
      const dir = join(out, String(i));
      writeFiles(dir, { 'manifest.json': b.manifest, 'trials.jsonl': b.lines() });
      return dir;
    });
    const rows = batches.flatMap((b) => b.read());
    const r = aggregate(rows);
    expect(aggregate([...rows, ...rows].reverse())).toEqual(r);
    expect(r.models.map((m) => m.model)).toEqual(['alpha', 'beta']);
    expect(r.models[0].summary.find((m) => m.arm === full)).toMatchObject({
      n: 2,
      pass: 0.5,
      hit: 0.5,
      tokens: 80,
      uncached: 50,
      active: 1000,
      masks: 1,
    });
    expect(r.models[0].horizon.map((m) => m.n)).toEqual([1, 1]);
    expect(r.models[0].effects[0].pass).toEqual({ n: 2, estimate: 0.5, ci: [0, 1] });
    expect(r.summary.find((m) => m.arm === frozen)).toMatchObject({ n: 4, unsafe: 4 });
    expect(r.effects[0]).toMatchObject({
      pass: { n: 4, estimate: 0.75, ci: [0.25, 1] },
      tokens: { estimate: -20 },
      savings: { estimate: 20 },
      uncached: { estimate: -20 },
      steps: { estimate: -1 },
      active: { estimate: -1000 },
      compact: { estimate: -8 },
    });
    const md = join(out, 'aggregate.md'),
      tex = join(out, 'table.tex');
    execFileSync(process.execPath, [
      '--import',
      'tsx',
      'benchmarks/thesis/aggregate.ts',
      '--inputs',
      [...dirs.reverse(), dirs[0]].join(','),
      '--out',
      md,
      '--latex',
      tex,
    ]);
    verifyReports([
      [md, markdown(r)],
      [tex, latex(r)],
    ]);
    expect(readFileSync(md, 'utf8')).toContain('alpha|o-agent-full|1|1|0|1|80|50|1|1');
    expect(readFileSync(tex, 'utf8').match(/\\begin\{table\}\[t\]/g)).toHaveLength(2);
    expect(latex(r)).toContain('Pass@1 & 4 & 0.75 & 0.25 & 1');
    writeFileSync(tex, latex(r) + '\n');
    expect(() => verifyReports([[tex, latex(r)]])).toThrow('mismatch');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it('never crosses run, model, task or repeat boundaries and retains independent reruns', () => {
  const unmatched = [
    ...batch('a', 'alpha', horizon.id, [full]).read(),
    ...batch('b', 'alpha', horizon.id, [frozen]).read(),
    ...batch('a', 'beta', horizon.id, [frozen]).read(),
    ...batch('a', 'alpha', builds[0], [frozen]).read(),
  ];
  const split = batch('c', 'alpha', horizon.id, [full, frozen], 2).read();
  for (const t of split) if ((t.arm === full) === (t.repeat === 1)) t.pass = null;
  expect(aggregate([...unmatched, ...split]).effects[0].pass).toEqual({ n: 0, estimate: null, ci: null });
  const r = aggregate([...unmatched, ...batch('d', 'alpha').read(), ...batch('e', 'alpha').read()]);
  expect(r.effects[0].pass).toEqual({ n: 2, estimate: 1, ci: [1, 1] });
  expect(r.models[0].summary.find((m) => m.arm === full)?.n).toBe(3);
});

it('reconstructs legacy usage without imputing missing compactions or cache data', () => {
  const b = batch('old', 'alpha');
  const legacy = b.rows.map(({ uncachedTokens, modelCompactions, ...t }) => t);
  const read = () => parseRun(b.manifest, legacy.map((t) => JSON.stringify(t)).join('\n'));
  expect(aggregate(read()).effects[0].uncached).toEqual({ n: 1, estimate: -20, ci: null });
  expect(aggregate(read()).summary.every((m) => m.modelCompactions === null)).toBe(true);
  Object.assign(legacy[0], { cachedPromptTokens: null, cacheHitRate: null });
  expect(aggregate(read()).effects[0].uncached.n).toBe(0);
  Object.assign(legacy[0], metrics([]), { wallClockMs: 1000 });
  expect(aggregate(read()).effects[0].tokens.n).toBe(0);
  expect(aggregate(read()).effects[0].pass.n).toBe(1);
});

it('rejects incomplete, inconsistent or conflicting evidence', () => {
  const b = batch('run', 'alpha');
  expect(() => parseRun(b.manifest, JSON.stringify(b.rows[0]))).toThrow('Incomplete');
  const original = b.read();
  b.rows[0].pass = false;
  expect(() => aggregate([...original, ...b.read()])).toThrow('Conflicting');
  b.rows[0].totalTokens++;
  expect(() => b.read()).toThrow('token counts');
});

it.each(['pt_live_', 'sk-', 'https://api.prod.'])('blocks %s before writing either report', (prefix) => {
  const out = temp();
  try {
    expect(() => batch('run', prefix + 'example').read()).toThrow('sensitive');
    expect(() =>
      writeReports([
        [join(out, 'out.md'), 'safe'],
        [join(out, 'out.tex'), prefix],
      ]),
    ).toThrow('sensitive');
    expect(readdirSync(out)).toEqual([]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it('rolls back new output and preserves existing evidence on second write failure', () => {
  const out = temp();
  try {
    const tex = join(out, 'out.tex');
    writeFileSync(tex, 'original');
    expect(() =>
      writeReports([
        [join(out, 'out.md'), 'new'],
        [tex, 'replacement'],
      ]),
    ).toThrow('EEXIST');
    expect(readdirSync(out)).toEqual(['out.tex']);
    expect(readFileSync(tex, 'utf8')).toBe('original');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
