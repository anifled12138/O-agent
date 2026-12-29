import { setTimeout as delay } from 'node:timers/promises';
import { referencePrices } from '@harness/provider';
import type { ModelCostBreakdownItem, RuntimeOpsMetrics, SubprocessHealthItem } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';
import type { BrowserSessions } from '../plugins/browser.js';
import { OpsError, redact } from '../store-ops.js';

const day = 86400000;

function costs(ctx: ServerRouteContext, now: number) {
  const { prices, unit } = referencePrices();
  const providers = new Map(ctx.store.listProviders().map(p => [p.id, p]));
  const rows = ctx.store.ops.db.prepare(`
    WITH recent AS (
      SELECT COALESCE(json_extract(r.generation_json,'$.provider'),s.provider_id,'unknown') AS provider,
             COALESCE(json_extract(r.generation_json,'$.model'),s.model,'unknown') AS model,
             r.created_at>=? AS today, r.usage_json AS usage
      FROM runs r LEFT JOIN sessions s ON r.session_id=s.id WHERE r.created_at>=? AND r.created_at<=?
    )
    SELECT provider,model,today,count(*) AS runs,
      sum(json_extract(usage,'$.promptTokens')) AS prompt,
      sum(json_extract(usage,'$.cachedPromptTokens')) AS cached,
      sum(json_extract(usage,'$.completionTokens')) AS completion,
      sum(json_extract(usage,'$.totalTokens')) AS total
    FROM recent GROUP BY provider,model,today`)
    .all(new Date(now-day).toISOString(), new Date(now-7*day).toISOString(), new Date(now).toISOString());
  const byModel = new Map<string,ModelCostBreakdownItem>();
  let totalTokens24h = 0, totalTokens7d = 0, prompt24 = 0, cached24 = 0, usd24 = 0, usd7 = 0;
  let known24 = true, known7 = true;
  for (const row of rows) {
    const providerId = String(row.provider), model = String(row.model);
    const key = JSON.stringify([providerId,model]);
    const provider = providers.get(providerId);
    const rate = provider?.models.find(m => m.id === model)?.rates ?? prices[(provider?.kind ?? providerId) + '/' + model];
    const prompt = Number(row.prompt), cached = Math.min(prompt, Number(row.cached)), completion = Number(row.completion);
    const total = Number(row.total);
    const item: ModelCostBreakdownItem = byModel.get(key) ?? {
      providerId: redact(providerId), model: redact(model), runs: 0, promptTokens: 0, cachedPromptTokens: 0,
      completionTokens: 0, totalTokens: 0,
    };
    item.runs += Number(row.runs);
    item.promptTokens += prompt;
    item.cachedPromptTokens += cached;
    item.completionTokens += completion;
    item.totalTokens += total;
    totalTokens7d += total;
    if (row.today) {
      prompt24 += prompt;
      cached24 += cached;
      totalTokens24h += total;
    }
    if (rate) {
      const cost = ((prompt-cached)*rate.input + cached*rate.cached + completion*rate.output)/unit;
      item.estimatedUsd = (item.estimatedUsd ?? 0) + cost;
      usd7 += cost;
      if (row.today) usd24 += cost;
    } else if (total) {
      known7 = false;
      if (row.today) known24 = false;
    }
    byModel.set(key,item);
  }
  return { totalTokens24h, totalTokens7d, cacheHitRate24h: prompt24 ? cached24/prompt24 : 0,
    estimatedCostUsd24h: known24 ? usd24 : undefined, estimatedCostUsd7d: known7 ? usd7 : undefined,
    costByModel: [...byModel.values()] };
}

const browsers = (ctx: ServerRouteContext) => ctx.kernel.getService<BrowserSessions>('browser.sessions');
export async function metrics(ctx: ServerRouteContext): Promise<RuntimeOpsMetrics & { totalTokens7d: number }> {
  const now = Date.now();
  const subprocesses: SubprocessHealthItem[] = [];
  for (const task of ctx.store.async.listRunningTasks()) {
    subprocesses.push({ kind: 'async_task', id: task.id, label: task.kind, status: 'running', sessionId: task.sessionId,
      startedAt: task.createdAt, uptimeSec: Math.max(0, Math.floor((now-Date.parse(task.createdAt))/1000)), pid: task.pid,
      recyclable: task.ownerRuntimeId === ctx.config.runtimeId && task.ownerPid === process.pid });
  }
  for (const mcp of ctx.mcpManager.listServers()) {
    subprocesses.push({ kind: 'mcp', id: mcp.id, label: redact(mcp.name),
      status: mcp.status === 'disconnected' ? 'idle' : mcp.status, recyclable: mcp.enabled });
  }
  const browser = browsers(ctx);
  if (browser) {
    // Status polling does not take ownership, capture screenshots, or keep idle pages alive.
    const sessions = ctx.store.ops.db.prepare('SELECT id FROM sessions').all();
    for (let i=0; i<sessions.length; i+=16) {
      await Promise.all(sessions.slice(i,i+16).map(async row => {
        const id = String(row.id);
        try {
          const state = await browser.run(id, { action: 'status' }, false, AbortSignal.timeout(1500));
          if ('open' in state && state.open) subprocesses.push({
            kind: 'browser', id, sessionId: id, label: 'Browser', status: 'running', recyclable: !ctx.runManager.isRunning(id),
          });
        } catch {
          subprocesses.push({ kind: 'browser', id, sessionId: id, label: 'Browser', status: 'error', recyclable: false });
        }
      }));
    }
  }
  const mem = process.memoryUsage();
  return { generatedAt: new Date(now).toISOString(), uptimeSec: Math.floor(process.uptime()),
    memoryMb: { rss: Math.round(mem.rss/1048576), heapUsed: Math.round(mem.heapUsed/1048576) },
    activeRuns: ctx.runManager.getActiveSessionIds().length, pendingApprovals: ctx.approvalBroker.listAll().length,
    pendingQuestions: ctx.interactionBroker.listAll().length, ...costs(ctx, now), subprocesses };
}

export async function recycle(ctx: ServerRouteContext, kind: string, id: string) {
  const item = (await metrics(ctx)).subprocesses.find(s => s.id === id && s.kind === kind);
  if (!item) throw new OpsError(404, '未找到托管进程');
  if (!item.recyclable) throw new OpsError(409, '当前不可回收');
  if (kind === 'browser') {
    const browser = browsers(ctx)!;
    await ctx.runManager.withIdleSession(id, async () => {
      await browser.close(id);
      const state = await browser.run(id, { action: 'status' });
      if (!('open' in state) || state.open) throw new OpsError(409, '浏览器未关闭');
    });
  } else if (kind === 'mcp') {
    if (!ctx.mcpManager.listServers().find(s => s.id === id)?.enabled)
      throw new OpsError(409, 'MCP 配置已变化');
    await ctx.mcpManager.refreshServer(id);
    if (ctx.mcpManager.listServers().find(s => s.id === id)?.status !== 'connected')
      throw new OpsError(409, 'MCP 重连失败');
  } else if (kind === 'async_task') {
    const task = ctx.store.async.getTask(id);
    if (!task || task.status !== 'running' || task.ownerRuntimeId !== ctx.config.runtimeId ||
        task.ownerPid !== process.pid) throw new OpsError(409, '任务已变化');
    ctx.asyncCoordinator.killTask(task.sessionId, task.id);
    if (ctx.store.async.getTask(id)?.status !== 'killed') throw new OpsError(409, '任务未终止');
    if (task.pid && task.pid > 0) {
      // Probe only. Termination is delegated to the coordinator's owned child handle.
      for (let i = 0; i < 20; i++) {
        try { process.kill(task.pid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
          throw new OpsError(409, '无法确认子进程已退出');
        }
        if (i === 19) throw new OpsError(409, '子进程仍在退出中');
        await delay(50);
      }
    }
  } else throw new OpsError(400, '不支持回收');
  ctx.store.ops.log('info', 'recycle', '已回收 ' + kind);
}
