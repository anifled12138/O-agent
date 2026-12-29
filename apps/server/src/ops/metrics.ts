import { setTimeout as delay } from 'node:timers/promises';
import type { ModelUsage, ModelUsageBreakdownItem, RuntimeOpsMetrics, SubprocessHealthItem } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';
import type { BrowserSessions } from '../plugins/browser.js';
import { OpsError, redact } from '../store-ops.js';

const day = 86400000;

function emptyUsage(): ModelUsage {
  return { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function addUsage(target: ModelUsage, delta: ModelUsage) {
  target.promptTokens += delta.promptTokens;
  target.cachedPromptTokens += delta.cachedPromptTokens;
  target.completionTokens += delta.completionTokens;
  target.totalTokens += delta.totalTokens;
}

function cacheHitRate(usage: ModelUsage) {
  return usage.promptTokens ? usage.cachedPromptTokens / usage.promptTokens : 0;
}

function tokenUsage(ctx: ServerRouteContext, now: number) {
  const rows = ctx.store.ops.db.prepare(`
    WITH recent AS (
      SELECT COALESCE(json_extract(r.generation_json,'$.provider'),s.provider_id,'unknown') AS provider,
             COALESCE(json_extract(r.generation_json,'$.model'),s.model,'unknown') AS model,
             r.created_at>=? AS today,
             COALESCE(json_extract(r.usage_json,'$.promptTokens'),0) AS prompt,
             COALESCE(json_extract(r.usage_json,'$.cachedPromptTokens'),0) AS cached,
             COALESCE(json_extract(r.usage_json,'$.completionTokens'),0) AS completion,
             json_extract(r.usage_json,'$.totalTokens') AS total
      FROM runs r LEFT JOIN sessions s ON r.session_id=s.id WHERE r.created_at>=? AND r.created_at<=?
    )
    SELECT provider, model, today, count(*) AS runs,
      sum(prompt) AS promptTokens, sum(max(0,min(prompt,cached))) AS cachedPromptTokens,
      sum(completion) AS completionTokens, sum(COALESCE(total,prompt+completion)) AS totalTokens
    FROM recent GROUP BY provider,model,today`)
    .all(new Date(now-day).toISOString(), new Date(now-7*day).toISOString(), new Date(now).toISOString());
  const daily = emptyUsage();
  const weekly = emptyUsage();
  const byModel = new Map<string, ModelUsageBreakdownItem>();
  for (const row of rows) {
    const providerId = String(row.provider), model = String(row.model);
    const key = JSON.stringify([providerId, model]);
    const item = byModel.get(key) ?? {
      providerId: redact(providerId), model: redact(model), runs: 0, ...emptyUsage(), cacheHitRate: 0,
    };
    const usage = {
      promptTokens: Number(row.promptTokens), cachedPromptTokens: Number(row.cachedPromptTokens),
      completionTokens: Number(row.completionTokens), totalTokens: Number(row.totalTokens),
    };
    if (row.today) addUsage(daily, usage);
    addUsage(weekly, usage);
    addUsage(item, usage);
    item.runs += Number(row.runs);
    item.cacheHitRate = cacheHitRate(item);
    byModel.set(key, item);
  }
  return {
    promptTokens24h: daily.promptTokens, cachedPromptTokens24h: daily.cachedPromptTokens,
    completionTokens24h: daily.completionTokens, totalTokens24h: daily.totalTokens, cacheHitRate24h: cacheHitRate(daily),
    promptTokens7d: weekly.promptTokens, cachedPromptTokens7d: weekly.cachedPromptTokens,
    completionTokens7d: weekly.completionTokens, totalTokens7d: weekly.totalTokens, cacheHitRate7d: cacheHitRate(weekly),
    usageByModel: [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens),
  };
}

function recovery(ctx: ServerRouteContext) {
  // Count current sessions, not historical runs. Match getActiveLease's persisted ownership check.
  const row = ctx.store.ops.db.prepare(`
    SELECT count(*) FILTER (WHERE status='interrupted') AS interrupted,
           count(*) FILTER (WHERE status='needs_reconciliation') AS reconciliation,
           (SELECT count(*) FROM run_leases) AS leases
    FROM sessions`).get()!;
  return {
    interruptedSessions: Number(row.interrupted),
    needsReconciliationSessions: Number(row.reconciliation),
    activeLeases: Number(row.leases),
  };
}

const browsers = (ctx: ServerRouteContext) => ctx.kernel.getService<BrowserSessions>('browser.sessions');
export async function metrics(ctx: ServerRouteContext): Promise<RuntimeOpsMetrics & { recovery: ReturnType<typeof recovery> }> {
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
    pendingQuestions: ctx.interactionBroker.listAll().length, ...tokenUsage(ctx, now), recovery: recovery(ctx), subprocesses };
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
