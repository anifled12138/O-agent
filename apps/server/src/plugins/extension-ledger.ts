import { newId, type ExtensionPolicy } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';
import { CapabilityError } from './extension-capabilities.js';
import { realpathSync } from 'node:fs';

export type Permit = { id: string; policy: ExtensionPolicy; workspace?: string };
export function permit(ctx: ServerRouteContext, raw: unknown): Permit {
  const p = (raw === undefined ? { scope: 'version' } : raw) as ExtensionPolicy;
  if (!p || !['once','session','workspace','version'].includes(p.scope) ||
      Object.keys(p).some(k => !['scope','sessionId','maxCalls','budgetMicros','costPerCallMicros'].includes(k)) ||
      [p.maxCalls,p.budgetMicros,p.costPerCallMicros].some(x => x !== undefined && (!Number.isSafeInteger(x) || x <= 0)) ||
      (p.budgetMicros === undefined) !== (p.costPerCallMicros === undefined))
    throw Error('请检查范围、正整数调用次数与预算。预算和每次预扣金额须同时填写。');
  const scoped = p.scope === 'session' || p.scope === 'workspace';
  const session = scoped && typeof p.sessionId === 'string' ? ctx.store.getSession(p.sessionId) : undefined;
  if (scoped && (!session || session.executionNodeId !== ctx.config.runtimeId)) throw Error('请先选择本机会话');
  return { id: newId('grant'), policy: p, workspace: p.scope === 'workspace'
    ? realpathSync.native(session!.workspaceDir) : undefined };
}

export function checkScope(ctx: ServerRouteContext, grant: Permit, sessionId?: string) {
  const session = sessionId && ctx.store.getSession(sessionId);
  const { scope } = grant.policy;
  if (scope === 'session' || scope === 'workspace') {
    if (!session || session.executionNodeId !== ctx.config.runtimeId ||
        (scope === 'session' ? session.id !== grant.policy.sessionId :
          realpathSync.native(session.workspaceDir) !== grant.workspace))
      throw new CapabilityError('不在授权会话或工作区内', 403);
  }
}

export function reserve(ctx: ServerRouteContext, grant: Permit, plugin: string, key: string,
  sessionId?: string, workflow?: string) {
  const db = ctx.store.plugins.db;
  const id = newId('invoke');
  const { policy: p } = grant;
  const fee = p.costPerCallMicros ?? 0;
  const reason = ctx.store.withSessionWrite(() => {
    let denial: string | undefined;
    try { checkScope(ctx, grant, sessionId); } catch { denial = '超出授权范围'; }
    const used = db.prepare("SELECT count(*) AS n FROM extension_calls WHERE grant_id=? AND status!='denied'")
      .get(grant.id)!.n as number;
    if (used >= (p.scope === 'once' ? 1 : p.maxCalls ?? Infinity) ||
        (p.budgetMicros !== undefined && BigInt(used + 1) * BigInt(fee) > BigInt(p.budgetMicros)))
      denial = '授权额度已用尽，请重新授权';
    // Reserve before dispatch. A failed/aborted transport may already have incurred a charge.
    db.prepare('INSERT INTO extension_calls VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id,plugin,key,grant.id,sessionId ?? null,workflow ?? null,denial ? 'denied' : 'running',
        denial ? 0 : fee,new Date().toISOString());
    return denial;
  });
  if (reason) throw new CapabilityError(reason, 403);
  return (status: 'completed' | 'failed' | 'revoked') => {
    if (!db.prepare("UPDATE extension_calls SET status=? WHERE id=? AND status='running'").run(status,id).changes)
      throw Error('调用记录保存失败');
  };
}
