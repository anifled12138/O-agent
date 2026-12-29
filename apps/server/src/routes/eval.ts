import {
  probeBwrap, chromiumPath, goldenSuite, omemoryBenchSuite, v3RegressionSuite, listReports, reportDir, saveReport,
} from '@harness/eval';
import type { DeploymentHealthSummary } from '@harness/protocol';
import { runOMemoryBench } from '../eval/omemory-bench-runner.js';
import { runV3Regression } from '../eval/v3-regression-runner.js';
import type { RouteRegistrar } from './context.js';

export const registerEvalRoutes: RouteRegistrar = (app, ctx) => {
  const runs = () => (ctx.config.dataDir === ':memory:' ? [] : listReports(reportDir(ctx.config.dataDir)));
  app.get('/api/v2/eval/suites', async (c) => {
    const reports = await runs();
    const suites = [goldenSuite, omemoryBenchSuite, v3RegressionSuite].map(suite => ({
      ...suite, lastRun: reports.find(report => report.suiteId === suite.id),
    }));
    return c.json({ suites });
  });
  // Only local, model-free benchmarks can be started through HTTP.
  app.post('/api/v2/eval/run', async (c) => {
    const body: unknown = c.req.raw.body === null ? {} : await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return c.json({ error: 'Expected a JSON object' }, 400);
    const suiteId = 'suiteId' in body ? body.suiteId : omemoryBenchSuite.id;
    if (suiteId !== omemoryBenchSuite.id && suiteId !== v3RegressionSuite.id)
      return c.json({ error: 'Unknown or unsupported evaluation suite' }, 400);
    try {
      const report = suiteId === v3RegressionSuite.id ? await runV3Regression() : await runOMemoryBench();
      if (ctx.config.dataDir !== ':memory:') await saveReport(reportDir(ctx.config.dataDir), report);
      return c.json({ ok: report.passedCases === report.totalCases, report });
    } catch (error) {
      console.error('eval.run_failed', error);
      return c.json({ ok: false, error: 'Evaluation or report persistence failed' }, 500);
    }
  });
  app.get('/api/v2/eval/runs', async (c) => c.json({ runs: await runs() }));
  app.get('/api/v2/eval/runs/:id', async (c) => {
    const run = (await runs()).find((r) => r.runId === c.req.param('id'));
    return run ? c.json(run) : c.json({ error: 'Unknown evaluation run' }, 404);
  });
  app.get('/api/v2/eval/health', async (c) => {
    const bwrapAvailable = await probeBwrap().catch(() => false);
    return c.json({
      runtimeKind: ctx.config.runtimeKind === 'local' ? 'desktop' : 'cloud',
      platform: process.platform,
      nodeVersion: process.version,
      uptimeSec: Math.floor(process.uptime()),
      chromiumAvailable: Boolean(chromiumPath()),
      bwrapAvailable,
      authEnabled: Boolean(ctx.config.authToken),
      eventChainValid: ctx.store.verifyEventChain().valid,
    } satisfies DeploymentHealthSummary);
  });
};
