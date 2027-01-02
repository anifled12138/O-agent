import { matchesCron } from '../scheduler.js';
import { auditCapabilitySource, runPureFragment } from '@harness/sandbox';
import { canonicalJSON, newId, type ClientExtensionView, type ExtensionWorkflow } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';
import { CapabilityError } from './extension-capabilities.js';

type View = ClientExtensionView;
type Flow = ExtensionWorkflow;
type Input = Record<string, unknown>;
type Call = (view: View, key: string, input: Input, signal: AbortSignal, scope: string, job: string) => Promise<unknown>;

export function validateFlows(flows: Flow[] | undefined, requested: Record<string, string>) {
  if (flows === undefined) return;
  if (!Array.isArray(flows)) throw Error('client.workflows 需要数组');
  const ids = new Set<string>();
  for (const flow of flows) {
    if (!flow || typeof flow.id !== 'string' || !/^[\w.-]+$/.test(flow.id) || ids.has(flow.id) ||
        typeof flow.on !== 'string' || !/^[\w.-]+$/.test(flow.on) || !Array.isArray(flow.steps) || !flow.steps.length)
      throw Error('工作流需要唯一 id、事件 on 和非空 steps');
    ids.add(flow.id);
    if (flow.on === 'schedule') {
      if (String(flow.steps[0]?.use).startsWith('mcp.')) throw Error('外部工具不能作为定时会话的授权来源');
      if (!flow.cron || typeof flow.cron !== 'string') throw Error('定时流程需要 cron 表达式');
      matchesCron(flow.cron,new Date(),flow.timezone);
    }
    for (const step of flow.steps) if (!step || typeof step.use !== 'string' || !Object.hasOwn(requested, step.use))
      throw Error('每一步须先声明 capabilityRequests');
    for (const source of [...flow.steps.map(step => step.map), ...(flow.save === undefined ? [] : [flow.save])])
      if (typeof source !== 'string' || !auditCapabilitySource(source, 'L1_FRAGMENT').passed)
        throw Error('工作流 map/save 需要通过 L1 审计的纯函数');
  }
}

export class ExtensionWorkflows {
  private scheduled = new Set<string>();
  private readonly lanes = new Map<string, Promise<unknown>>();
  private readonly stop = new AbortController();
  private readonly db;
  constructor(private ctx: ServerRouteContext, private views: () => View[], private call: Call) {
    this.db = ctx.store.plugins.db;
    this.db.exec("DELETE FROM extension_inputs WHERE id IN (SELECT id FROM extension_jobs WHERE status='running');" +
      "UPDATE extension_jobs SET status='interrupted' WHERE status='running';" +
      "UPDATE extension_calls SET status='interrupted' WHERE status='running'");
    const unsubscribe = ctx.scheduler.subscribeTicks(now => {
      for (const v of views()) for (const flow of v.client.workflows ?? []) {
        if (flow.on !== 'schedule' || !this.ready(v,flow) || !matchesCron(flow.cron!,now,flow.timezone)) continue;
        const target = v.access?.find(a => a.policy?.scope === 'session' && flow.steps[0].use === a.id);
        const session = target?.policy?.sessionId;
        if (!session || !ctx.store.getSession(session)) continue;
        // Cron schedules have minute resolution. The database uniqueness constraint persists across restarts.
        this.insert(v,flow,session,'cron:'+now.toISOString().split(':').slice(0,2).join(':'));
        this.sync(v,flow);
      }
    });
    ctx.kernel.rootScope.effect('extension-schedules',unsubscribe);
    ctx.kernel.provideService(ctx.kernel.rootScope,'extension.trigger',
      (pluginId:string,name:string,revision:string,session:string,payload?:unknown) => {
        const v = views().find(v => v.id === pluginId && v.moduleRevision === revision);
        const flow = v?.client.workflows?.find(f => f.id === name && f.on === 'trigger');
        if (!v || !flow || !this.ready(v,flow)) throw Error('请检查触发器绑定的工作流版本和授权');
        if (payload === undefined) return;
        const event = newId('trigger');
        const job = this.insert(v,flow,session,event);
        this.db.prepare('INSERT INTO extension_inputs VALUES(?,?)').run(job,JSON.stringify(payload));
        // The enclosing trigger transaction must commit before the worker can claim this row.
        queueMicrotask(() => {
          if (!this.stop.signal.aborted && this.db.prepare('SELECT 1 FROM extension_jobs WHERE id=?').get(job))
            this.sync(v,flow);
        });
        return job;
      });
    ctx.kernel.events.subscribe(e => {
      for (const view of views()) for (const flow of view.client.workflows ?? [])
        if (flow.on === e.kind) this.sync(view, flow);
    }, ctx.kernel.rootScope);
    ctx.kernel.rootScope.beforeDispose(async () => {
      this.stop.abort();
      await Promise.allSettled(this.lanes.values());
    });
  }

  private binding(v: View, flow: Flow) {
    return canonicalJSON([v.id,v.trustReason,v.moduleRevision,flow.id]);
  }

  reconcile(view: View) {
    for (const flow of view.client.workflows ?? []) this.sync(view, flow);
  }

  private ready(view: View, flow: Flow) {
    return view.enabled && view.trusted && !view.error &&
      flow.steps.every(step => view.access?.some(a => a.id === step.use && a.allowed));
  }

  private sync(view: View, flow: Flow) {
    if (this.stop.signal.aborted) return;
    const binding = this.binding(view,flow);
    if (!this.ready(view,flow)) {
      this.db.prepare("DELETE FROM extension_inputs WHERE id IN (SELECT id FROM extension_jobs WHERE revision=? AND status='queued')").run(binding);
      this.db.prepare('DELETE FROM extension_progress WHERE binding=?').run(binding);
      this.db.prepare("UPDATE extension_jobs SET status='revoked' WHERE plugin=? AND workflow=? AND revision=? AND status='queued'")
        .run(view.id,flow.id,binding);
      return;
    }
    this.ctx.store.withSessionWrite(() => {
      const end = Number(this.db.prepare('SELECT coalesce(max(rowid),0) AS n FROM events').get()!.n);
      const cursor = this.db.prepare('SELECT cursor FROM extension_progress WHERE binding=?').get(binding);
      if (cursor && end > Number(cursor.cursor)) {
        const events = this.db.prepare('SELECT id,task_id FROM events WHERE rowid>? AND rowid<=? AND origin_runtime_id=? AND kind=? ORDER BY rowid')
          .all(cursor.cursor,end,this.ctx.config.runtimeId,flow.on);
        for (const e of events) if (this.ctx.store.getSession(String(e.task_id)))
          this.insert(view,flow,String(e.task_id),String(e.id));
      }
      this.db.prepare('INSERT OR REPLACE INTO extension_progress VALUES(?,?)').run(binding,end);
    });
    for (const row of this.db.prepare("SELECT id,session,event_id FROM extension_jobs WHERE revision=? AND status='queued' ORDER BY rowid").all(binding))
      if (!this.scheduled.has(String(row.id))) void this.enqueue(view,flow,String(row.session),String(row.id),String(row.event_id)).catch(error => console.error('Workflow dispatch failed', error));
  }

  private insert(v: View, flow: Flow, session: string, event: string) {
    const id = newId('job');
    this.db.prepare("INSERT OR IGNORE INTO extension_jobs VALUES(?,?,?,?,?,?,'queued',NULL,?)")
      .run(id,v.id,this.binding(v,flow),flow.id,event,session,new Date().toISOString());
    return id;
  }

  manual(v: View, name: string, session: string) {
    const flow = v.client.workflows?.find(f => f.id === name);
    if (!flow || !this.ctx.store.getSession(session)) throw new CapabilityError('工作流或会话不存在',404);
    const event = newId('manual');
    return this.enqueue(v,flow,session,this.insert(v,flow,session,event),event,true);
  }

  private enqueue(v: View, flow: Flow, session: string, id: string, event: string, manual = false) {
    this.scheduled.add(id);
    const lane = canonicalJSON([v.id,session]);
    const previous = this.lanes.get(lane) ?? Promise.resolve();
    const work = previous.then(() => this.execute(v,flow,session,id,event,manual));
    const tail = work.then(() => undefined, () => undefined);
    this.lanes.set(lane,tail);
    void tail.then(() => { this.scheduled.delete(id); if (this.lanes.get(lane) === tail) this.lanes.delete(lane); });
    return work;
  }

  private async execute(v: View, flow: Flow, sessionId: string, id: string, eventId: string, manual: boolean) {
    const signal = this.stop.signal;
    if (!this.db.prepare("UPDATE extension_jobs SET status='running' WHERE id=? AND status='queued'").run(id).changes) {
      const saved = this.db.prepare('SELECT status FROM extension_jobs WHERE id=?').get(id);
      if (!saved) throw Error('工作流记录不存在');
      return { id, status: String(saved.status) };
    }
    const binding = this.binding(v,flow);
    const finish = (status: string, detail?: string) => this.ctx.store.withSessionWrite(() => {
      this.db.prepare('UPDATE extension_jobs SET status=?,detail=? WHERE id=?').run(status,detail ?? null,id);
      this.db.prepare('DELETE FROM extension_inputs WHERE id=?').run(id);
      const saved = this.db.prepare('SELECT status,detail FROM extension_jobs WHERE id=?').get(id);
      if (saved?.status !== status || saved.detail !== (detail ?? null)) throw Error('工作流终态回读失败');
      return { id,status,detail };
    });
    try {
      signal.throwIfAborted();
      if (!manual && this.ctx.runManager.isRunning(sessionId)) {
        const run = this.ctx.runManager.subscribe(sessionId, () => {});
        run.unsubscribe();
        await run.promise;
      }
      // Pure value/skip mappings still belong to the authorized workflow version.
      const assertCurrent = () => {
        signal.throwIfAborted();
        const current = this.views().find(view => view.id === v.id);
        if (!current || this.binding(current, flow) !== binding || !this.ready(current, flow))
          throw new CapabilityError('工作流版本或授权已变化', 403);
      };
      assertCurrent();
      const row = this.db.prepare('SELECT value FROM extension_state WHERE binding=? AND session=?').get(binding,sessionId);
      const results: unknown[] = [];
      const received = this.db.prepare('SELECT payload FROM extension_inputs WHERE id=?').get(id);
      const input = { payload:received ? JSON.parse(String(received.payload)) : undefined, sessionId, manual, eventId, kind: manual ? 'manual' : flow.on,
        settings:this.ctx.store.plugins.kvGet(v.id,'workflow.settings')?.value ?? {},
        now: Date.now(), state: row ? JSON.parse(String(row.value)) : {}, results };
      const map = async (sourceCode: string) => (await runPureFragment({ sourceCode, input, signal })).output;
      for (const step of flow.steps) {
        assertCurrent();
        const mapped = await map(step.map);
        assertCurrent();
        if (mapped.skip === true) return finish('skipped');
        if (Object.hasOwn(mapped,'value')) { results.push(mapped.value); continue; }
        const args = mapped.args;
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            ('sessionId' in args && args.sessionId !== sessionId)) throw new CapabilityError('步骤输入无效或跨会话',403);
        results.push(await this.call(v,step.use,args as Input,signal,sessionId,id));
      }
      const state = flow.save ? await map(flow.save) : undefined;
      return this.ctx.store.withSessionWrite(() => {
        assertCurrent();
        if (state) this.db.prepare('INSERT OR REPLACE INTO extension_state VALUES(?,?,?)')
          .run(binding,sessionId,JSON.stringify(state));
        return { ...finish('completed'), ...(manual ? { output: results.at(-1) } : {}) };
      });
    } catch (e) {
      const denied = e instanceof CapabilityError && e.status === 403;
      return finish(signal.aborted ? 'interrupted' : denied ? 'waiting_approval' : 'failed',
        e instanceof CapabilityError ? e.message : '步骤失败，请检查输入映射与能力配置');
    }
  }
}
