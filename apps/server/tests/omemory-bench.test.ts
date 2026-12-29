import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  goldenSuite, listReports, omemoryBenchSuite, v3RegressionSuite, reportDir, saveReport, summarize, type EvalRunReport,
} from '@harness/eval';
import { HarnessServerApp } from '../src/app.js';
import { runOMemoryBench } from '../src/eval/omemory-bench-runner.js';

function verify(report: EvalRunReport) {
  expect(report).toMatchObject({
    suiteId: 'omemory-bench', totalCases: 10, passedCases: 10, passRate: 1,
    promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0,
  });
  expect(report.cases.map(c => c.caseId)).toEqual([
    'cross-session-l1-pin', 'temp-session-isolation', 'bitemporal-supersede', 'bitemporal-history-asof',
    'chinese-bigram-and-identifier', 'one-hop-link-recall', 'worktree-share-and-isolation',
    'chitchat-zero-recall', 'hard-delete-zero-residue', 'kv-cache-prefix-and-redaction',
  ]);
  for (const trial of report.cases) {
    expect(trial.passed, trial.failureReason).toBe(true);
    expect(trial.durationMs).toBeGreaterThan(0);
  }
  expect(report.avgDurationMs).toBe(report.cases.reduce((sum, c) => sum + c.durationMs, 0) / 10);
}

it('runs ten real offline memory checks', async () => {
  verify(await runOMemoryBench());
});

describe('O-Memory evaluation API', () => {
  let dir: string;
  let server: HarnessServerApp;
  async function createApp(dataDir: string) {
    server = new HarnessServerApp({ dataDir, runtimeKind: 'local', runtimeId: 'bench',
      runtimeName: 'bench', masterSecret: 'bench-test-only', authToken: 'bench-token' });
    await server.init();
  }

  const request = (suffix: string, body?: unknown) => server.app.request('/api/v2/eval/' + suffix, {
    method: suffix === 'run' ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer bench-token', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'omemory-api-'));
    vi.stubEnv('HARNESS_EVAL_DIR', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('keeps all suites and their own latest reports across a restart and a failed republish', async () => {
    await createApp(dir);
    expect(await (await request('suites')).json()).toEqual({ suites: [goldenSuite, omemoryBenchSuite, v3RegressionSuite] });
    const root = reportDir(dir);
    const golden = summarize('mock', 'replay-v1', [{
      caseId: 'invoice', title: 'Invoice', category: 'backend', passed: true, durationMs: 32,
      promptTokens: 10, cachedPromptTokens: 0, completionTokens: 5, totalTokens: 15,
    }]);
    await saveReport(root, golden);
    const response = await request('run', { suiteId: 'omemory-bench' });
    expect(response.status).toBe(200);
    const { ok, report } = await response.json() as { ok: boolean; report: EvalRunReport };
    verify(report);
    expect(ok).toBe(true);
    expect(server.store.memory.list()).toEqual([]);
    await expect(saveReport(root, { ...report, modelId: 'changed' })).rejects.toThrow();
    await expect(saveReport(root, { ...report, runId: randomUUID(), passedCases: 0 }))
      .rejects.toThrow('Memory report verification failed');
    expect(await listReports(root)).toEqual([report, golden]);
    await server.shutdown();
    await createApp(dir);
    expect(await (await request('suites')).json()).toEqual({ suites: [
      { ...goldenSuite, lastRun: golden }, { ...omemoryBenchSuite, lastRun: report }, v3RegressionSuite,
    ] });
    expect(await (await request('runs')).json()).toEqual({ runs: [report, golden] });
    expect(await (await request('runs/' + report.runId)).json()).toEqual(report);
    expect(await (await request('runs/' + golden.runId)).json()).toEqual(golden);
  });

  it('records a failed Git check without claiming success or skipping subsequent checks', async () => {
    await createApp(dir);
    vi.stubEnv('PATH', dir);
    const response = await request('run');
    const { ok, report } = await response.json() as { ok: boolean; report: EvalRunReport };
    expect(ok).toBe(false);
    expect(report).toMatchObject({ totalCases: 10, passedCases: 9, passRate: 0.9 });
    expect(report.cases.filter(c => !c.passed)).toMatchObject([
      { caseId: 'worktree-share-and-isolation', failureReason: expect.any(String) },
    ]);
    expect(await (await request('runs/' + report.runId)).json()).toEqual(report);
  });

  it('rejects invalid suites and defaults to O-Memory without persistence in memory mode', async () => {
    vi.stubEnv('HARNESS_EVAL_DIR', dir);
    await createApp(':memory:');
    for (const suiteId of ['unknown', 'golden-v1', '', null, 123])
      expect((await request('run', { suiteId })).status).toBe(400);
    const response = await request('run', {});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, report: { suiteId: 'omemory-bench', passedCases: 10 } });
    expect(await (await request('runs')).json()).toEqual({ runs: [] });
    expect(await readdir(dir)).toEqual([]);
  });

  it('does not report success when the report directory cannot be created', async () => {
    await createApp(dir);
    await writeFile(reportDir(dir), 'blocked');
    const response = await request('run');
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false });
  });
});
