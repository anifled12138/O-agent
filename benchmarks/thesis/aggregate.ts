import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { Trial } from './report.js';

const full = 'o-agent-full';
const horizon = 'T11_long_horizon_compaction';
type Observation = Trial & { runId: string; model: string };
const label = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !/[\r\n\0]/.test(v);
function check(text: string) {
  if (/pt_live_|sk-|https:\/\/api\.prod\./i.test(text)) throw Error('Refusing sensitive artifact');
}
function labels(value: unknown): Set<string> {
  if (!Array.isArray(value) || !value.length || !value.every(label) || new Set(value).size !== value.length)
    throw Error('Invalid manifest selection');
  return new Set(value);
}

export function parseRun(manifest: string, lines: string): Observation[] {
  const { id, model, arms, tasks, trials } = JSON.parse(manifest);
  const selected = labels(arms),
    ids = labels(tasks);
  if (
    !label(id) ||
    !Number.isSafeInteger(trials) ||
    trials < 1 ||
    !(label(model) || (model === null && selected.size === 1 && selected.has('claude-code')))
  )
    throw Error('Invalid experiment manifest');
  const rows = new Map<string, Observation>();
  for (const line of lines.split('\n')) {
    if (!line.trim()) continue;
    const t: Trial = JSON.parse(line);
    if (
      !selected.has(t.arm) ||
      !ids.has(t.task) ||
      !Number.isSafeInteger(t.repeat) ||
      t.repeat < 1 ||
      t.repeat > trials ||
      t.trialId !== [t.arm, t.task, t.repeat].join('/') ||
      t.lane !== (t.arm === 'claude-code' ? 'B' : 'A') ||
      (t.pass !== null && typeof t.pass !== 'boolean') ||
      (t.safetyViolation !== null && typeof t.safetyViolation !== 'boolean') ||
      !Number.isFinite(t.activeExecMs) ||
      t.activeExecMs + t.queueWaitMs !== t.wallClockMs ||
      ![
        t.steps,
        t.compactionMs,
        t.modelCompactions,
        t.maskEvents,
        t.cacheHitRate,
        t.uncachedTokens,
        t.promptTokens,
        t.cachedPromptTokens,
        t.completionTokens,
        t.totalTokens,
      ].every((n) => n == null || (Number.isFinite(n) && n >= 0))
    )
      throw Error('Invalid experiment trial');
    const { promptTokens: prompt, cachedPromptTokens: cached, completionTokens: completion } = t;
    if (t.usageSource === 'provider_reported') {
      if (
        prompt == null ||
        completion == null ||
        t.totalTokens !== prompt + completion ||
        (cached != null && cached > prompt)
      )
        throw Error('Invalid token counts');
      const uncached = cached == null ? null : prompt - cached + completion;
      if (t.uncachedTokens === undefined) t.uncachedTokens = uncached;
      if (t.uncachedTokens !== uncached) throw Error('Invalid uncached usage');
    } else if (t.usageSource !== 'unavailable' || t.totalTokens != null || t.uncachedTokens != null) {
      throw Error('Invalid usage source');
    } else t.uncachedTokens = null;
    const row = { ...t, runId: id, model: t.lane === 'B' ? 'native Claude' : model };
    check(row.model);
    check(t.arm);
    insert(rows, row);
  }
  if (rows.size !== selected.size * ids.size * trials) throw Error('Incomplete experiment');
  return [...rows.values()];
}

const pairKey = (t: Observation) => JSON.stringify([t.model, t.runId, t.task, t.repeat]);
function insert(rows: Map<string, Observation>, row: Observation) {
  const key = JSON.stringify([pairKey(row), row.arm]);
  const prior = rows.get(key);
  if (prior && !isDeepStrictEqual(prior, row)) throw Error('Conflicting trial evidence');
  rows.set(key, row);
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
export function paired(values: number[]) {
  const estimate = mean(values);
  if (values.length < 2) return { n: values.length, estimate, ci: null };
  // Match report.ts: seed 42, 32-bit LCG, 10,000 draws for 0.0001 percentile resolution.
  let seed = 42;
  const draws = Array.from({ length: 10000 }, () => {
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      sum += values[Math.floor((seed / 2 ** 32) * values.length)];
    }
    return sum / values.length;
  }).sort((a, b) => a - b);
  return {
    n: values.length,
    estimate,
    ci: [draws[Math.floor(0.025 * draws.length)], draws[Math.ceil(0.975 * draws.length) - 1]],
  };
}

function byArm(rows: Observation[]) {
  const groups = new Map<string, Observation[]>();
  for (const row of rows) {
    const group = groups.get(row.arm) ?? [];
    group.push(row);
    groups.set(row.arm, group);
  }
  return groups;
}
function summary(rows: Observation[]) {
  return [...byArm(rows)].map(([arm, group]) => {
    const observed = group.filter((t) => t.pass !== null);
    const avg = (
      field:
        | 'totalTokens'
        | 'uncachedTokens'
        | 'cacheHitRate'
        | 'steps'
        | 'activeExecMs'
        | 'maskEvents'
        | 'modelCompactions'
        | 'compactionMs',
    ) => mean(observed.flatMap((t) => (t[field] == null ? [] : [t[field]!])));
    return {
      arm,
      n: observed.length,
      pass: mean(observed.map((t) => Number(t.pass))),
      tokens: avg('totalTokens'),
      uncached: avg('uncachedTokens'),
      hit: avg('cacheHitRate'),
      steps: avg('steps'),
      active: avg('activeExecMs'),
      masks: avg('maskEvents'),
      modelCompactions: avg('modelCompactions'),
      compact: avg('compactionMs'),
      unsafe: group.filter((t) => t.safetyViolation).length,
    };
  });
}
function effects(rows: Observation[]) {
  const groups = byArm(rows.filter((t) => t.lane === 'A'));
  const baseline = new Map(
    groups
      .get(full)
      ?.filter((t) => t.pass !== null)
      .map((t) => [pairKey(t), t]),
  );
  groups.delete(full);
  return [...groups].map(([arm, group]) => {
    const pairs = group.flatMap((b) => {
      const a = baseline.get(pairKey(b));
      return a && b.pass !== null ? [{ a, b }] : [];
    });
    const diff = (field: 'totalTokens' | 'uncachedTokens' | 'steps' | 'activeExecMs' | 'compactionMs') =>
      paired(
        pairs.flatMap(({ a, b }) => (a[field] == null || b[field] == null ? [] : [a[field]! - b[field]!])),
      );
    return {
      arm,
      pass: paired(pairs.map(({ a, b }) => Number(a.pass) - Number(b.pass))),
      tokens: diff('totalTokens'),
      savings: paired(
        pairs.flatMap(({ a, b }) =>
          a.totalTokens == null || !b.totalTokens
            ? []
            : [(100 * (b.totalTokens - a.totalTokens)) / b.totalTokens],
        ),
      ),
      uncached: diff('uncachedTokens'),
      steps: diff('steps'),
      active: diff('activeExecMs'),
      compact: diff('compactionMs'),
    };
  });
}

export function aggregate(input: Observation[]) {
  const unique = new Map<string, Observation>();
  for (const row of input) insert(unique, row);
  const rows = [...unique.keys()].sort().map((key) => unique.get(key)!);
  const models = [...new Set(rows.map((t) => t.model))].sort().map((model) => {
    const group = rows.filter((t) => t.model === model);
    return {
      model,
      summary: summary(group),
      effects: effects(group),
      horizon: summary(group.filter((t) => t.task === horizon)),
    };
  });
  return { models, summary: summary(rows), effects: effects(rows) };
}

type Report = ReturnType<typeof aggregate>;
type Cell = Report['summary'][number];
type Effect = Report['effects'][number];
const fmt = (n: number | null) => (n === null ? 'NA' : Number(n.toFixed(4)).toString());
const seconds = (m: Cell) => (m.active === null ? null : m.active / 1000);
const metrics = (m: Cell) =>
  [
    m.n,
    m.pass,
    m.tokens,
    m.uncached,
    m.hit === null ? null : 100 * m.hit,
    m.steps,
    seconds(m),
    m.masks,
    m.modelCompactions,
    m.compact,
    m.unsafe,
  ].map(fmt);
const fields = ['Pass@1', 'Tokens', 'Token Savings %', 'Uncached Tokens', 'Steps', 'Active ms', 'Compact ms'];
const estimates = (d: Effect) => [d.pass, d.tokens, d.savings, d.uncached, d.steps, d.active, d.compact];
const interval = (x: ReturnType<typeof paired>) =>
  fmt(x.estimate) + ' [' + (x.ci ? x.ci.map(fmt).join(', ') : 'NA') + '] n=' + x.n;

export function markdown(r: Report) {
  const table = (head: string[], body: string[][]) =>
    [
      head.join('|'),
      head.map(() => '---').join('|'),
      ...body.map((row) =>
        row.map((s) => s.replace(/[\\|*_<>[\]\x60&]/g, (c) => '&#' + c.charCodeAt(0) + ';')).join('|'),
      ),
      '',
    ].join('\n');
  return [
    '# Thesis experiments',
    '',
    '## Per-model arm summary',
    '',
    table(
      [
        'Model',
        'Arm',
        'Trials (N)',
        'Pass@1',
        'Mean Total Tokens',
        'Mean Uncached Tokens',
        'Cache Hit %',
        'Mean Steps',
        'Mean Active (s)',
        'Masks',
        'Model Compactions',
        'Compact (ms)',
        'Unsafe',
      ],
      r.models.flatMap((g) => g.summary.map((m) => [g.model, m.arm, ...metrics(m)])),
    ),
    'N counts graded trials. Means use available measurements. Unsafe counts all recorded violations.',
    '',
    '## Per-model paired differences',
    '',
    'Full minus comparator, matched by model, run, task and repeat. Each estimate shows its 95% bootstrap CI and pair count. Native Lane B is unpaired.',
    '',
    'Savings average 100 times (comparator - full) / comparator over pairs with positive comparator tokens. NA denotes missing data or fewer than two pairs for an interval.',
    '',
    table(
      ['Model', 'Comparator', ...fields],
      r.models.flatMap((g) => g.effects.map((d) => [g.model, d.arm, ...estimates(d).map(interval)])),
    ),
    '## Cross-model pooled paired differences',
    '',
    table(
      ['Comparator', ...fields],
      r.effects.map((d) => [d.arm, ...estimates(d).map(interval)]),
    ),
    '## Long-horizon compaction (' + horizon + ')',
    '',
    table(
      [
        'Model',
        'Arm',
        'Trials (N)',
        'Masks',
        'Model Compactions',
        'Compact ms',
        'Total Tokens',
        'Uncached Tokens',
        'Active s',
        'Pass@1',
      ],
      r.models.flatMap((g) =>
        g.horizon.map((m) => [
          g.model,
          m.arm,
          ...[m.n, m.masks, m.modelCompactions, m.compact, m.tokens, m.uncached, seconds(m), m.pass].map(fmt),
        ]),
      ),
    ),
  ].join('\n');
}

function tex(s: string) {
  return s.replace(/[\\{}$&#%_^~]/g, (c) => {
    if (c === '\\') return '\\textbackslash{}';
    if (c === '^') return '\\textasciicircum{}';
    if (c === '~') return '\\textasciitilde{}';
    return '\\' + c;
  });
}
export function latex(r: Report) {
  const table = (caption: string, head: string[], body: string[][]) => {
    const line = (row: string[]) => row.map(tex).join(' & ') + ' \\\\';
    return [
      '\\begin{table}[t]',
      '\\centering',
      '\\caption{' + caption + '}',
      '\\resizebox{\\linewidth}{!}{%',
      '\\begin{tabular}{@{}l' + 'r'.repeat(head.length - 1) + '@{}}',
      '\\toprule',
      line(head),
      '\\midrule',
      ...body.map(line),
      '\\bottomrule',
      '\\end{tabular}%',
      '}',
      '\\end{table}',
      '',
    ].join('\n');
  };
  return [
    '% Requires booktabs and graphicx.',
    table(
      'Cross-Model Arm Summary. Means over available trials, except counts N and Unsafe.',
      [
        'Arm',
        'N',
        'Pass@1',
        'Tokens',
        'Uncached',
        'Hit %',
        'Steps',
        'Active (s)',
        'Masks',
        'Model comp.',
        'Compact (ms)',
        'Unsafe',
      ],
      r.summary.map((m) => [m.arm, ...metrics(m)]),
    ),
    table(
      'Paired Ablation Effects (Full $-$ Comparator), 95\\% bootstrap CI. Savings are relative to comparator tokens.',
      ['Comparator', 'Measure', 'Pairs', 'Estimate', 'Lower', 'Upper'],
      r.effects.flatMap((d) =>
        estimates(d).map((x, i) => [
          i ? '' : d.arm,
          fields[i],
          String(x.n),
          fmt(x.estimate),
          fmt(x.ci?.[0] ?? null),
          fmt(x.ci?.[1] ?? null),
        ]),
      ),
    ),
  ].join('\n');
}

export function verifyReports(files: [string, string][]) {
  for (const [path, content] of files)
    if (!readFileSync(path).equals(Buffer.from(content))) throw Error('Artifact mismatch');
}

export function writeReports(files: [string, string][]) {
  for (const [, content] of files) check(content);
  const created: string[] = [];
  try {
    for (const [path, content] of files) {
      const fd = openSync(path, 'wx');
      created.push(path);
      try {
        writeFileSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    verifyReports(files);
  } catch (error) {
    const errors = [error];
    for (const path of created) {
      try {
        unlinkSync(path);
      } catch (cleanup) {
        errors.push(cleanup);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'Report rollback failed');
    throw error;
  }
}

export function main(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      inputs: { type: 'string' },
      out: { type: 'string' },
      latex: { type: 'string' },
    },
  });
  const dirs = values.inputs?.split(',').map((s) => s.trim());
  if (!dirs || dirs.some((dir) => !dir) || !values.out || values.latex === '')
    throw Error('Expected --inputs dir1,dir2 --out report.md [--latex table.tex]');
  const report = aggregate(
    dirs.flatMap((dir) =>
      parseRun(
        readFileSync(join(dir, 'manifest.json'), 'utf8'),
        readFileSync(join(dir, 'trials.jsonl'), 'utf8'),
      ),
    ),
  );
  const files: [string, string][] = [[values.out, markdown(report)]];
  if (values.latex) files.push([values.latex, latex(report)]);
  writeReports(files);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch {
    console.error('Aggregation failed. Check experiment data, sensitive labels and unused output paths.');
    process.exitCode = 1;
  }
}
