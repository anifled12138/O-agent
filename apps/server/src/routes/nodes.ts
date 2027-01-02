import type { Hono } from 'hono';
import { DEFAULT_PERMISSION_PROFILE, newId } from '@harness/protocol';
import { normalizeCloudHttpUrl } from '../cloud-link.js';
import { browserRelay, type RelayDispatch } from '../plugins/browser-relay.js';
import type { ChatSession } from '../store.js';
import type { SessionTransferBundle } from '../app.js';
import type { ConnectedLocalNode, ServerRouteContext, StoredCloudLinkSetting } from './context.js';

// Match the existing app-local-nodes dispatch deadline unless the operator specifies one.
function cloudSignal(signal: AbortSignal) {
  const timeout = Number(process.env.HARNESS_CLOUD_TIMEOUT_MS ?? 30_000);
  return AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
}

// Keep cleanup obligations tied to the connection that owns the ephemeral
// desktop views. A replacement socket cannot inherit or control those views.
const cleanupOnDelete = new WeakMap<ConnectedLocalNode, Set<string>>();

// Resolve the execution node from the stored session on each dispatch. Never trust
// a nodeId, workspace or tool name supplied in browser command JSON.
export function remoteBrowser(ctx: ServerRouteContext, id: string): RelayDispatch | undefined {
  const nodeId = ctx.store.getSession(id)?.executionNodeId;
  if (!nodeId || nodeId === ctx.config.runtimeId) return;
  if (ctx.config.runtimeKind !== 'cloud' || !ctx.config.authToken?.trim())
    throw new Error('浏览器中继需要已认证的云端连接');
  const node = ctx.localNodes.get(nodeId);
  if (node?.info.kind !== 'local') throw new Error('本地浏览器节点未连接');
  return async (command, agent) => {
    if (ctx.localNodes.get(nodeId) !== node) throw new Error('本地浏览器节点已更换');
    const result = await ctx.dispatchToLocalNode<{ output: Record<string, unknown> }>(nodeId, {
      type: 'remote.exec_tool', toolName: browserRelay, sessionId: id, args: { command, agent },
    }, 35_000);
    if (!result?.output || typeof result.output !== 'object') throw new Error('无效的浏览器中继响应');
    if (result.output.open === true) {
      const ids = cleanupOnDelete.get(node) ?? new Set<string>();
      ids.add(id);
      cleanupOnDelete.set(node, ids);
    } else if (result.output.open === false) cleanupOnDelete.get(node)?.delete(id);
    return result.output;
  };
}

export function registerNodeRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.use('/api/v2/sessions/:id', async (c,next) => {
    if (c.req.method === 'DELETE') {
      const id = c.req.param('id');
      const session = ctx.store.getSession(id);
      const node = session && ctx.localNodes.get(session.executionNodeId);
      if (node && node.info.status !== 'offline' && cleanupOnDelete.get(node)?.has(id)) {
        try {
          const result = await remoteBrowser(ctx,id)?.({action:'close'},false);
          if (result?.open !== false) throw new Error('无法确认本地浏览器已关闭');
        } catch (error) { return c.json({error:String(error).slice(0,350)},409); }
      }
    }
    await next();
  });

  // 2. Runtime Nodes & Built-in Cloud Link (Desktop <-> Cloud Tunnel)
  app.get('/api/v2/nodes', (c) => {
    return c.json({
      nodes: [ctx.getSelfNodeInfo(), ...Array.from(ctx.localNodes.values()).map((n) => n.info)],
    });
  });

  // Cloud -> Remote Local Node: inspect existing local desktop sessions over WS tunnel
  app.get('/api/v2/nodes/:nodeId/sessions', async (c) => {
    const nodeId = c.req.param('nodeId');
    if (nodeId === ctx.config.runtimeId) {
      return c.json({ sessions: ctx.store.listSessions() });
    }
    try {
      const res = await ctx.dispatchToLocalNode<{ sessions: ChatSession[] }>(nodeId, {
        type: 'remote.list_sessions',
      });
      return c.json({ sessions: res.sessions ?? [] });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Cloud -> Remote Local Node: pull an existing desktop session into Cloud (as cloud copy or bound remote control)
  app.post('/api/v2/nodes/:nodeId/pull-session', async (c) => {
    const nodeId = c.req.param('nodeId');
    const body = (await c.req.json()) as {
      remoteSessionId: string;
      mode?: 'cloud_copy' | 'remote_control';
    };
    if (!body.remoteSessionId) return c.json({ error: '缺少 remoteSessionId' }, 400);
    try {
      if (body.mode === 'cloud_copy') {
        const exported = await ctx.dispatchToLocalNode<{ bundle: SessionTransferBundle }>(
          nodeId, { type: 'remote.export_session', sessionId: body.remoteSessionId }, 60_000);
        const imported = await ctx.importSessionBundle(exported.bundle, '（来自桌面端）');
        return c.json({ ok: true, mode: body.mode, ...imported });
      }
      // Separate wire operation: an older peer must never fall back to sending the workspace.
      if (!ctx.localNodes.get(nodeId)?.info.sessionContext)
        return c.json({ error: '请更新桌面端以支持不复制文件的远程续聊' }, 409);
      const { bundle } = await ctx.dispatchToLocalNode<{ bundle: {
        id: string; title: string; workspaceDir: string; summary?: string;
        messages: { role: 'user' | 'assistant'; content: string; createdAt: string }[];
      } }>(nodeId, { type: 'remote.session_context', sessionId: body.remoteSessionId });
      if (bundle.id !== body.remoteSessionId || !bundle.workspaceDir || !Array.isArray(bundle.messages))
        throw new Error('远程会话引用无效');
      const now = new Date().toISOString();
      const provider = ctx.store.listProviders()[0];
      const session: ChatSession = {
        id: newId('sess'), title: bundle.title + '（远程续聊）', providerId: provider?.id ?? null,
        model: provider?.model ?? null, executionNodeId: nodeId, workspaceDir: bundle.workspaceDir,
        permissionProfile: DEFAULT_PERMISSION_PROFILE, compactedSummary: bundle.summary,
        status: 'idle', planSteps: [], createdAt: now, updatedAt: now,
      };
      ctx.store.withSessionWrite(() => {
        ctx.store.createSession(session);
        for (const { role, content, createdAt } of bundle.messages) {
          if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string')
            throw new Error('远程会话消息无效');
          ctx.store.saveMessage({ id: newId('msg'), sessionId: session.id, role, content, createdAt, toolCalls: [] });
        }
      });
      return c.json({ ok: true, mode: 'remote_control', session, fileCount: 0,
        messageCount: bundle.messages.length, importedToolCount: 0 });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/v2/cloud-link', (c) => {
    return c.json({ status: ctx.cloudLink.getStatus() });
  });

  app.put('/api/v2/cloud-link', async (c) => {
    const body = (await c.req.json()) as {
      enabled?: boolean;
      cloudUrl?: string;
      token?: string;
      deviceName?: string;
    };
    const prev = ctx.cloudLink.getConfig();
    const cloudUrl =
      body.cloudUrl !== undefined ? normalizeCloudHttpUrl(body.cloudUrl) : prev.cloudUrl;
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : prev.enabled;
    const token = body.token !== undefined ? body.token.trim() : prev.token;
    const deviceName =
      body.deviceName !== undefined ? body.deviceName.trim() || ctx.config.runtimeName : prev.deviceName;

    if (enabled && !cloudUrl) {
      return c.json({ error: '请先填写云端服务器地址（例如 https://your-cloud-host:8787）' }, 400);
    }

    const stored: StoredCloudLinkSetting = {
      enabled,
      cloudUrl,
      encryptedToken: token ? ctx.vault.encrypt(token) : undefined,
      deviceName,
    };
    ctx.store.setSetting('cloud_link_config', stored);
    ctx.cloudLink.updateConfig({ enabled, cloudUrl, token, deviceName });
    return c.json({ ok: true, status: ctx.cloudLink.getStatus() });
  });

  app.get('/api/v2/cloud-link/remote-sessions', async (c) => {
    const cfg = ctx.cloudLink.getConfig();
    if (!cfg.cloudUrl) return c.json({ error: '尚未配置云端服务器地址' }, 400);
    try {
      const headers: Record<string, string> = {};
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      const res = await fetch(`${cfg.cloudUrl}/api/v2/sessions`, { headers, signal: cloudSignal(c.req.raw.signal) });
      const data = (await res.json().catch(() => ({}))) as { sessions?: ChatSession[]; error?: string };
      if (!res.ok) return c.json({ error: data.error ?? `云端请求失败 (${res.status})` }, 400);
      return c.json({ sessions: data.sessions ?? [] });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/cloud-link/pull-session', async (c) => {
    const cfg = ctx.cloudLink.getConfig();
    if (!cfg.cloudUrl) return c.json({ error: '尚未配置云端服务器地址' }, 400);
    const { remoteSessionId } = (await c.req.json()) as { remoteSessionId: string };
    if (!remoteSessionId) return c.json({ error: '缺少 remoteSessionId' }, 400);
    try {
      const headers: Record<string, string> = {};
      if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
      const res = await fetch(
        `${cfg.cloudUrl}/api/v2/sessions/${encodeURIComponent(remoteSessionId)}/export-bundle`,
        { headers, signal: cloudSignal(c.req.raw.signal) },
      );
      const data = (await res.json().catch(() => ({}))) as {
        bundle?: SessionTransferBundle;
        error?: string;
      };
      if (!res.ok || !data.bundle) {
        return c.json({ error: data.error ?? `拉取云端会话失败 (${res.status})` }, 400);
      }
      const imported = await ctx.importSessionBundle(data.bundle, '（来自云端）');
      return c.json({ ok: true, ...imported });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Copy portable files and chat only. Historical checkpoints stay on their original node.
  app.get('/api/v2/sessions/:id/export-bundle', async (c) => {
    try {
      const bundle = await ctx.exportSessionBundle(c.req.param('id'));
      return c.json({ ok: true, bundle });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return c.json({ error }, error === '会话不存在' ? 404 : 409);
    }
  });

  app.post('/api/v2/handoff/import', async (c) => {
    try {
      const body = (await c.req.json()) as { bundle: SessionTransferBundle; titleSuffix?: string };
      if (!body.bundle) return c.json({ error: '缺少 bundle 数据' }, 400);
      const imported = await ctx.importSessionBundle(
        body.bundle,
        body.titleSuffix ?? `（接管自 ${body.bundle.sourceNodeName || '远程设备'}）`,
      );
      return c.json({ ok: true, ...imported });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post('/api/v2/sessions/:id/handoff', async (c) => {
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: 'local_clone' | 'push_to_cloud';
      targetNodeId?: string;
      cloudUrl?: string;
      token?: string;
    };

    const linkCfg = ctx.cloudLink.getConfig();
    const targetCloudUrl = normalizeCloudHttpUrl(body.cloudUrl ?? linkCfg.cloudUrl);
    const shouldPushCloud =
      body.mode === 'push_to_cloud' ||
      (!body.mode && ctx.config.runtimeKind === 'local' && ctx.cloudLink.getStatus().state === 'connected');

    if (shouldPushCloud) {
      if (!targetCloudUrl) {
        return c.json({ error: '尚未配置云端服务器地址，请在「设置与设备」中连接云端' }, 400);
      }
      try {
        const bundle = await ctx.exportSessionBundle(session.id);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const token = body.token?.trim() || linkCfg.token;
        if (token) headers.Authorization = `Bearer ${token}`;

        const res = await fetch(`${targetCloudUrl}/api/v2/handoff/import`, {
          method: 'POST',
          headers, signal: cloudSignal(c.req.raw.signal),
          body: JSON.stringify({ bundle }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          session?: ChatSession;
          workspaceVerified?: boolean;
          transferMode?: string;
          fileCount?: number;
          messageCount?: number;
          importedToolCount?: number;
          error?: string;
        };
        if (!res.ok || !data.session || !data.workspaceVerified || data.transferMode !== 'workspace_copy') {
          return c.json({ error: data.error ?? `推送到云端失败 (${res.status})` }, 400);
        }
        return c.json({
          ok: true,
          mode: 'push_to_cloud',
          remoteUrl: targetCloudUrl,
          remoteSessionId: data.session.id,
          session: data.session,
          fileCount: data.fileCount ?? 0,
          messageCount: data.messageCount ?? 0,
          importedToolCount: data.importedToolCount ?? 0,
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    let bundle;
    try {
      bundle = await ctx.exportSessionBundle(session.id);
    } catch (error) {
      return c.json({ error: String(error) }, 409);
    }
    const cloned = await ctx.importSessionBundle(bundle, '（已接管）');
    if (body.targetNodeId && body.targetNodeId !== ctx.config.runtimeId) {
      cloned.session.executionNodeId = body.targetNodeId;
      ctx.store.updateSessionWorkspace(cloned.session.id, { executionNodeId: body.targetNodeId });
    }
    return c.json({
      ok: true,
      mode: 'local_clone',
      ...cloned,
    });
  });
}
