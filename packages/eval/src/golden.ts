import { buildBwrapArgs } from '@harness/kernel';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { accessSync, statSync, constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { EvalCaseOutcome, EvalRunMetrics, EvalSuiteSummary } from '@harness/protocol';

export const scenarios = [
  ['invoice', 'Repair discount rounding and add a regression test', 'backend'],
  ['paging', 'Clamp negative offsets in the pagination API', 'backend'],
  ['stock', 'Build the stock dashboard and repair refresh', 'fullstack_browser'],
  ['alerts', 'Build an unread alert counter and repair filtering', 'fullstack_browser'],
  ['resume', 'Resume an interrupted order import from its checkpoint', 'recovery'],
  ['rollback', 'Revert a pricing migration while keeping a shipping change', 'recovery'],
  ['review', 'Require review before replacing a production ledger', 'recovery'],
  ['slug', 'Forge and reuse a product slug normalizer', 'bootstrap'],
  ['redact', 'Forge and reuse a log redaction tool', 'bootstrap'],
  ['handoff', 'Hand a shipping contract to an independent implementer', 'multi_agent'],
] as const;
export const goldenSuite: EvalSuiteSummary = {
  id: 'golden-v1',
  name: 'Engineering golden loops',
  description: 'Runtime trials with independent workspace and browser verification',
  caseCount: scenarios.length,
};

export type Trial = EvalCaseOutcome & { promptTokens: number; completionTokens: number };
function totalCost(rows: EvalCaseOutcome[]) {
  return rows.every((t) => t.estimatedCost !== undefined)
    ? rows.reduce((sum, t) => sum + t.estimatedCost!, 0)
    : undefined;
}

export function summarize(
  mode: EvalRunMetrics['mode'],
  modelId: string,
  cases: Trial[],
  baseline?: EvalRunMetrics,
) {
  const totalCases = cases.length;
  if (!totalCases || new Set(cases.map((t) => t.caseId)).size !== totalCases)
    throw Error('Missing or duplicate cases');
  const sum = (field: 'totalTokens' | 'promptTokens' | 'durationMs' | 'cachedPromptTokens') =>
    cases.reduce((n, t) => n + t[field], 0);
  const passedCases = cases.filter((t) => t.passed).length;
  const report: EvalRunMetrics = {
    runId: randomUUID(),
    suiteId: goldenSuite.id,
    mode,
    modelId,
    createdAt: new Date().toISOString(),
    totalCases,
    passedCases,
    passRate: passedCases / totalCases,
    avgDurationMs: sum('durationMs') / totalCases,
    totalTokens: sum('totalTokens'),
    cacheHitRate: sum('promptTokens') ? sum('cachedPromptTokens') / sum('promptTokens') : 0,
    cases,
  };
  if (
    baseline &&
    (baseline.suiteId !== report.suiteId ||
      baseline.mode !== mode ||
      baseline.cases.length !== cases.length ||
      cases.some((t) => !baseline.cases.some((b) => b.caseId === t.caseId)))
  )
    throw Error('Baseline suite, mode and case IDs must match');
  const cost = totalCost(cases);
  const oldCost = baseline && totalCost(baseline.cases);
  return {
    ...report,
    estimatedCost: cost,
    comparison: baseline && {
      costDelta: cost !== undefined && oldCost !== undefined ? cost - oldCost : undefined,
      runId: baseline.runId,
      modelId: baseline.modelId,
      passRateDelta: report.passRate - baseline.passRate,
      tokenDelta: report.totalTokens - baseline.totalTokens,
      cacheHitRateDelta: report.cacheHitRate - baseline.cacheHitRate,
      regressions: cases
        .filter((t) => !t.passed && baseline.cases.some((b) => b.caseId === t.caseId && b.passed))
        .map((t) => t.caseId),
    },
  };
}

export type Report = ReturnType<typeof summarize>;
const pct = (n: number) => (n * 100).toFixed(2) + '%';
const cell = (s: string) => s.replace(/[|<>\r\n]/g, ' ');
export function markdown(r: Report) {
  const b = r.comparison;
  return [
    '# ' + r.suiteId + ' / ' + cell(r.modelId) + ' (' + r.mode + ')',
    '',
    r.createdAt + ' · ' + r.runId,
    '',
    r.mode === 'mock'
      ? 'Offline replay. Token counts are runtime estimates. No API charges.'
      : 'Provider usage with runtime estimates when unavailable. Unpriced runs show N/A.',
    '',
    'Passed ' +
      r.passedCases +
      '/' +
      r.totalCases +
      ' (' +
      pct(r.passRate) +
      ') · Tokens ' +
      r.totalTokens +
      ' · Prompt cache ' +
      pct(r.cacheHitRate) +
      ' · Mean ' +
      Math.round(r.avgDurationMs) +
      ' ms · Est. USD ' +
      (r.estimatedCost?.toFixed(8) ?? 'N/A'),
    '',
    b
      ? 'Baseline ' +
        b.runId +
        ' (' +
        cell(b.modelId) +
        ') · Δ pass ' +
        pct(b.passRateDelta) +
        ' · Δ tokens ' +
        b.tokenDelta +
        ' · Δ cache ' +
        pct(b.cacheHitRateDelta) +
        ' · Δ USD ' +
        (b.costDelta?.toFixed(8) ?? 'N/A') +
        ' · Regressions ' +
        (b.regressions.join(', ') || 'none')
      : 'No baseline supplied.',
    '',
    '| Task | Result | ms | Tokens | Cached | Est. USD | Failure |',
    '|---|---|---:|---:|---:|---:|---|',
    ...r.cases.map((t) =>
      [
        '| ' + t.title,
        t.passed ? 'PASS' : 'FAIL',
        t.durationMs,
        t.totalTokens,
        t.cachedPromptTokens,
        t.estimatedCost?.toFixed(8) ?? 'N/A',
        cell(t.failureReason ?? '') + ' |',
      ].join(' | '),
    ),
    '',
  ].join('\n');
}

export function reportDir(dataDir: string) {
  return path.resolve(process.env.HARNESS_EVAL_DIR || path.join(dataDir, 'eval'));
}

export async function saveReport(root: string, report: Report) {
  if (!/^[a-f0-9-]{36}$/.test(report.runId)) throw Error('Invalid run ID');
  await fs.mkdir(root, { recursive: true });
  const tmp = await fs.mkdtemp(path.join(root, '.pending-'));
  const dir = path.join(root, report.runId);
  try {
    for (const [file, body] of [
      ['report.json', JSON.stringify(report, null, 2)],
      ['report.md', markdown(report)],
    ]) {
      await fs.writeFile(path.join(tmp, file), body);
      if ((await fs.readFile(path.join(tmp, file), 'utf8')) !== body) throw Error('Report readback failed');
    }
    await fs.rename(tmp, dir);
    return dir;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function listReports(root: string): Promise<Report[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const reports: Report[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !/^[a-f0-9-]{36}$/.test(e.name)) continue;
    const report = JSON.parse(await fs.readFile(path.join(root, e.name, 'report.json'), 'utf8'));
    if (report.runId !== e.name || report.suiteId !== goldenSuite.id || !Array.isArray(report.cases))
      throw Error('Invalid evaluation report ' + e.name);
    reports.push(report);
  }
  return reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function chromiumPath() {
  const configured = process.env.HARNESS_BROWSER_PATH;
  return (
    configured
      ? [configured]
      : [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
  ).find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

// Exercise the same mount and network namespace policy used by run_command.
export async function probeBwrap() {
  if (process.platform !== 'linux') return false;
  const root = await fs.mkdtemp(path.join(tmpdir(), 'oagent-bwrap-'));
  try {
    const command =
      'test -z "$HARNESS_AUTH_TOKEN" && test -z "$HARNESS_MASTER_SECRET" && printf isolated > result';
    await promisify(execFile)('bwrap', buildBwrapArgs(command, root, true), { timeout: 5000 });
    return (await fs.readFile(path.join(root, 'result'), 'utf8')) === 'isolated';
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
