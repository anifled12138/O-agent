import { probeBwrap, chromiumPath, goldenSuite, listReports, reportDir } from '@harness/eval';
import type { DeploymentHealthSummary } from '@harness/protocol';
import type { RouteRegistrar } from './context.js';

export const registerEvalRoutes: RouteRegistrar = (app, ctx) => {
  const runs = () => (ctx.config.dataDir === ':memory:' ? [] : listReports(reportDir(ctx.config.dataDir)));
  app.get('/api/v2/eval/suites', async (c) =>
    c.json({ suites: [{ ...goldenSuite, lastRun: (await runs())[0] }] }),
  );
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
