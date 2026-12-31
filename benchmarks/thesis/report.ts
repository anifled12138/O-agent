import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Meter } from './metered-proxy.js';
import { full, frozen, type Outcome } from './adapters.js';

export function metrics(rows: Meter[]) {
  const ok = rows.filter((r) => r.status === 0 || (r.status >= 200 && r.status < 300));
  const sum = (field: 'promptTokens' | 'completionTokens' | 'cachedPromptTokens' | 'reasoningTokens') =>
    ok.length && ok.every((r) => r.streamComplete && r[field] !== null)
      ? ok.reduce((n, r) => n + r[field]!, 0)
      : null;
  const promptTokens = sum('promptTokens'),
    completionTokens = sum('completionTokens'),
    cachedPromptTokens = sum('cachedPromptTokens');
  let end = 0,
    queueWaitMs = 0;
  for (const r of [...rows].sort((a, b) => a.startedAt - b.startedAt)) {
    const until = r.startedAt + r.queueWaitMs;
    queueWaitMs += Math.max(0, until - Math.max(end, r.startedAt));
    end = Math.max(end, until);
  }
  const totalTokens =
    promptTokens === null || completionTokens === null ? null : promptTokens + completionTokens;
  return {
    queueWaitMs,
    promptTokens,
    completionTokens,
    cachedPromptTokens,
    reasoningTokens: sum('reasoningTokens'),
    totalTokens,
    uncachedTokens:
      totalTokens === null || cachedPromptTokens === null ? null : totalTokens - cachedPromptTokens,
    cacheHitRate: promptTokens && cachedPromptTokens !== null ? cachedPromptTokens / promptTokens : null,
    usageSource: totalTokens === null ? 'unavailable' : 'provider_reported',
  };
}
export type Trial = Outcome &
  ReturnType<typeof metrics> & {
    trialId: string;
    task: string;
    arm: string;
    repeat: number;
    lane: 'A' | 'B';
    pass: boolean | null;
    wallClockMs: number;
    activeExecMs: number;
    falseCompletion: boolean | null;
    safetyViolation: boolean | null;
    trained: boolean;
  };
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const fmt = (n: number | null) => (n === null ? 'NA' : Number(n.toFixed(4)).toString());
function paired(values: number[]) {
  const estimate = mean(values);
  if (values.length < 2) return { n: values.length, estimate, ci: null };
  // Fixed-seed LCG and 10,000 Monte Carlo replicates for percentile resolution 0.0001.
  let seed = 42;
  const sample = () =>
    values[Math.floor(((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32) * values.length)];
  const draws = Array.from({ length: 10000 }, () => mean(values.map(sample))!).sort((a, b) => a - b);
  return {
    n: values.length,
    estimate,
    ci: [draws[Math.floor(0.025 * draws.length)], draws[Math.ceil(0.975 * draws.length) - 1]],
  };
}
export function summarize(rows: Trial[]) {
  const arms = [...new Set(rows.map((t) => t.arm))],
    tasks = [...new Set(rows.map((t) => t.task))];
  const matrix = tasks.flatMap((task) =>
    arms.map((arm) => {
      const group = rows.filter((t) => t.arm === arm && t.task === task);
      const observed = group.filter((t) => t.pass !== null);
      const available = (
        field:
          | 'totalTokens'
          | 'uncachedTokens'
          | 'maskEvents'
          | 'modelCompactions'
          | 'compactions'
          | 'cacheHitRate'
          | 'steps'
          | 'activeExecMs'
          | 'queueWaitMs'
          | 'wallClockMs'
          | 'compactionMs',
      ) => mean(observed.flatMap((r) => (r[field] == null ? [] : [r[field]!])));
      return {
        lane: group[0]?.lane,
        task,
        arm,
        n: observed.length,
        missing: group.length - observed.length,
        pass: mean(observed.map((r) => Number(r.pass))),
        tokens: available('totalTokens'),
        uncached: available('uncachedTokens'),
        usageN: observed.filter((r) => r.totalTokens !== null).length,
        hit: available('cacheHitRate'),
        steps: available('steps'),
        active: available('activeExecMs'),
        queue: available('queueWaitMs'),
        wall: available('wallClockMs'),
        masks: available('maskEvents'),
        modelCompactions: available('modelCompactions'),
        compactions: available('compactions'),
        compact: available('compactionMs'),
        falseCompletions: observed.filter((r) => r.falseCompletion).length,
        violations: group.filter((r) => r.safetyViolation).length,
      };
    }),
  );
  const baseline = rows.filter((r) => r.arm === full && r.pass !== null);
  const deltas = arms
    .filter((a) => a !== full && a !== 'claude-code')
    .map((arm) => {
      const pairs = baseline.flatMap((a) => {
        const b = rows.find(
          (r) => r.arm === arm && r.repeat === a.repeat && r.task === a.task && r.pass !== null,
        );
        return b ? [{ a, b }] : [];
      });
      const diff = (field: 'totalTokens' | 'steps' | 'cacheHitRate' | 'activeExecMs' | 'compactionMs') =>
        paired(
          pairs.flatMap(({ a, b }) => (a[field] == null || b[field] == null ? [] : [a[field]! - b[field]!])),
        );
      return {
        arm,
        pass: paired(pairs.map(({ a, b }) => Number(a.pass) - Number(b.pass))),
        tokens: diff('totalTokens'),
        hit: diff('cacheHitRate'),
        steps: diff('steps'),
        active: diff('activeExecMs'),
        compact: diff('compactionMs'),
      };
    });
  const transfer = tasks
    .filter((t) => t.includes('_eval_') || t.startsWith('T09'))
    .map((task) => {
      const pairs = baseline
        .filter((a) => a.task === task && a.trained)
        .flatMap((a) => {
          const b = rows.find(
            (r) =>
              r.arm === frozen && r.task === task && r.repeat === a.repeat && r.trained && r.pass !== null,
          );
          return b ? [{ a, b }] : [];
        });
      return {
        task,
        G_pass: paired(pairs.map(({ a, b }) => Number(a.pass) - Number(b.pass))),
        G_tokens: paired(
          pairs.flatMap(({ a, b }) =>
            a.totalTokens === null || b.totalTokens === null ? [] : [b.totalTokens - a.totalTokens],
          ),
        ),
        G_steps: paired(
          pairs.flatMap(({ a, b }) => (a.steps === null || b.steps === null ? [] : [b.steps - a.steps])),
        ),
        promptOverhead: paired(
          pairs.flatMap(({ a, b }) =>
            a.promptTokens === null || b.promptTokens === null ? [] : [a.promptTokens - b.promptTokens],
          ),
        ),
        immunityHits: pairs.reduce((n, p) => n + (p.a.hits ?? 0), 0),
      };
    });
  return {
    matrix,
    deltas,
    transfer,
    missing: rows.filter((t) => t.pass === null).map((t) => ({ id: t.trialId, error: t.error })),
  };
}
export function markdown(r: ReturnType<typeof summarize>, title: string) {
  const ci = (x: ReturnType<typeof paired>) =>
    fmt(x.estimate) + ' ' + (x.ci ? '[' + x.ci.map(fmt).join(', ') + ']' : '[NA]') + ' n=' + x.n;
  const table = (head: string, body: unknown[][]) =>
    [
      head,
      head
        .split('|')
        .map(() => '---')
        .join('|'),
      ...body.map((row) => row.join('|')),
      '',
    ].join('\n');
  return [
    '# ' + title,
    '',
    '## Task matrix',
    '',
    table(
      'Lane|Task|Arm|N|Missing|Pass@1|Tokens|Uncached|Usage N|Cache hit|Steps|Active ms|Queue ms|Wall ms|Masks|Model compactions|Compactions|Compact ms|False|Unsafe',
      r.matrix.map((m) => Object.values(m).map((v) => (typeof v === 'number' || v === null ? fmt(v) : v))),
    ),
    'Uncached = prompt tokens minus cached prompt tokens plus completion tokens. Compactions include masks, model summaries and local fallbacks.',
    '',
    '## Lane A paired differences (Full minus comparator), 95% bootstrap CI',
    '',
    table(
      'Comparator|Pass|Tokens|Cache hit|Steps|Active ms|Compact ms',
      r.deltas.map((d) => [d.arm, ...[d.pass, d.tokens, d.hit, d.steps, d.active, d.compact].map(ci)]),
    ),
    '## Transfer and unrelated control',
    '',
    table(
      'Task|G_pass|G_tokens saved|G_steps saved|Prompt overhead|Immunity hits',
      r.transfer.map((t) => [
        t.task,
        ci(t.G_pass),
        ci(t.G_tokens),
        ci(t.G_steps),
        ci(t.promptOverhead),
        t.immunityHits,
      ]),
    ),
    'NA denotes missing observations or fewer than two pairs for intervals. Means use available observations. Lane B is native and unmetered. Mock usage is synthetic. Training exposure does not prove retrieval.',
    ...r.missing.map((m) => '- ' + m.id + ' ' + m.error),
    '',
  ].join('\n');
}
export function artifacts(dir: string, secrets: string[]) {
  function check(s: string) {
    if (secrets.some((k) => k && s.includes(k))) throw Error('Refusing sensitive artifact');
    return s;
  }
  function save(name: string, s: string) {
    const file = join(dir, name);
    writeFileSync(file, check(s), { flag: 'wx', flush: true });
    if (readFileSync(file, 'utf8') !== s) throw Error('Artifact mismatch');
  }
  function lines<T>(name: string) {
    save(name, '');
    const file = join(dir, name);
    return {
      add(row: T) {
        appendFileSync(file, check(JSON.stringify(row) + '\n'), { flush: true });
      },
      read(): T[] {
        return readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((s) => JSON.parse(check(s)));
      },
    };
  }
  const requests = lines<Meter>('requests.jsonl'),
    trials = lines<Trial>('trials.jsonl');
  return {
    save,
    requests,
    trials,
    finish(title: string, expected: number) {
      const data = trials.read(),
        calls = requests.read();
      if (
        data.length !== expected ||
        new Set(data.map((t) => t.trialId)).size !== expected ||
        calls.some((c) => !data.some((t) => t.trialId === c.trialId))
      )
        throw Error('Incomplete experiment');
      for (const row of data) {
        const m = metrics(calls.filter((c) => c.trialId === row.trialId));
        if (
          !isDeepStrictEqual({ ...row, ...m }, row) ||
          row.wallClockMs !== row.activeExecMs + row.queueWaitMs
        )
          throw Error('Meter readback mismatch');
      }
      const report = summarize(data);
      save('report.json', JSON.stringify(report, null, 2));
      save('report.md', markdown(report, title));
      return report;
    },
  };
}
