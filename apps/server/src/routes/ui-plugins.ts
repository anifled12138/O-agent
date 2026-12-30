import { registerClientExtensions } from '../plugins/client-extension-service.js';
import { redact } from '../store-ops.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from 'hono';
import {
  newId,
  type MountedUiPanelView,
  type PluginUiPermission,
  type UiPanelTicketResponse,
} from '@harness/protocol';
import { evaluateToolApproval } from '../approval.js';
import { DEFAULT_PLUGIN_KV_QUOTA_BYTES } from '../store-plugins.js';
import type { RouteRegistrar } from './context.js';
import type { LoadedPluginBundleView } from '../plugin-bundle.js';
import { modeOf, readBundleFile, scanUi, uiMime, validPanel } from '../plugins/ui-plugin-files.js';
import { updatingUi } from '../plugins/ui-plugin-install.js';
import { bridge, themeCss } from '../plugins/ui-plugin-sdk.js';

const csp =
  "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
const ttl = 10 * 60_000;
const random = () => randomBytes(32).toString('base64url');
type Ticket = {
  pluginId: string;
  panelId: string;
  version: string;
  nonce: string;
  expires: number;
  entry: string;
};
const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

function mounted(bundle: LoadedPluginBundleView | undefined): bundle is LoadedPluginBundleView {
  return !!bundle && bundle.enabled && bundle.lifecycleState === 'mounted' && !bundle.error;
}
function panels(bundle: LoadedPluginBundleView) {
  const seen = new Set<string>();
  for (const panel of bundle.uiPanels) {
    if (!validPanel(panel) || seen.has(panel.id)) return [];
    seen.add(panel.id);
  }
  return bundle.uiPanels;
}
function view(bundle: LoadedPluginBundleView): MountedUiPanelView[] {
  return panels(bundle).map((p) => ({
    pluginId: bundle.id,
    pluginName: bundle.name,
    version: bundle.version,
    panelId: p.id,
    title: p.title,
    slot: p.slot,
    icon: p.icon,
    renderMode: modeOf(p),
    permissions: p.permissions,
    matchToolNames: p.matchToolNames,
    declarativeSchema: p.declarativeSchema,
    defaultHeight: p.defaultHeight,
  }));
}

export const registerUiPluginRoutes: RouteRegistrar = (app, ctx) => {
  registerClientExtensions(app, ctx);
  const { kernel, pluginBundleManager: manager, store } = ctx;
  const tickets = new Map<string, Ticket>();
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let revision = kernel.currentEpoch;
  const epoch = () => Math.max(revision, kernel.currentEpoch);
  const snapshot = () => manager.listBundles().filter(mounted).flatMap(view);
  const send = (text: string) => {
    const chunk = encoder.encode(text);
    for (const stream of streams) {
      if ((stream.desiredSize ?? 0) <= 0) {
        streams.delete(stream);
        stream.error(Error('Slow plugin UI subscriber'));
      } else stream.enqueue(chunk);
    }
  };
  // A UI-only bundle may not advance the capability registry's epoch.
  const unsubscribe = manager.subscribe(({ kind, pluginId }) => {
    revision = epoch() + 1;
    for (const [id, t] of tickets) {
      const bundle = manager.getBundle(t.pluginId);
      if (t.pluginId === pluginId || !mounted(bundle) || bundle.version !== t.version) tickets.delete(id);
    }
    if (streams.size)
      send(
        'event: plugin_ui_changed\ndata: ' +
          JSON.stringify({ epoch: epoch(), kind, pluginId, panels: snapshot() }) +
          '\n\n',
      );
  });
  const heartbeat = setInterval(() => {
    for (const [id, t] of tickets) if (t.expires <= Date.now()) tickets.delete(id);
    send(': heartbeat\n\n');
  }, 15000);
  heartbeat.unref?.();
  kernel.rootScope.effect('ui-panels', () => {
    clearInterval(heartbeat);
    unsubscribe();
    for (const stream of streams) stream.close();
    streams.clear();
    tickets.clear();
  });

  for (const url of ['/api/v2/ui-panels', '/api/v2/ui-plugins/panels'])
    app.get(url, (c) => c.json({ epoch: epoch(), panels: snapshot() }));
  app.get('/api/v2/ui-panels/events', (c) => {
    let sink: ReadableStreamDefaultController<Uint8Array>;
    const stop = () => {
      if (streams.delete(sink)) sink.close();
      c.req.raw.signal.removeEventListener('abort', stop);
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          sink = controller;
          streams.add(sink);
          sink.enqueue(encoder.encode(': connected\n\n'));
          c.req.raw.signal.addEventListener('abort', stop, { once: true });
          if (c.req.raw.signal.aborted) stop();
        },
        cancel() {
          streams.delete(sink);
          c.req.raw.signal.removeEventListener('abort', stop);
        },
      },
      { highWaterMark: 32 },
    );
    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.post('/api/v2/ui-panels/:pluginId/:panelId/ticket', async (c) => {
    const { pluginId, panelId } = c.req.param();
    // importBundle notifies subscribers before the host has verified or restored the files.
    // A ticket request triggered by that SSE must bind to the final mounted panel.
    let bundle = manager.getBundle(pluginId);
    const pending = updatingUi(pluginId);
    if (pending) {
      await pending;
      bundle = manager.getBundle(pluginId);
    }
    if (!mounted(bundle)) return c.json({ error: 'Plugin not mounted' }, 404);
    if (updatingUi(pluginId)) return c.json({ error: 'Plugin updating' }, 409);
    const panel = panels(bundle).find((p) => p.id === panelId);
    if (!panel) return c.json({ error: 'Panel not found' }, 404);
    const entry = modeOf(panel) === 'sandbox_html' ? panel.entry! : 'ui/panel.json';
    const ticket = random(),
      nonce = random(),
      expires = Date.now() + ttl;
    if (tickets.size >= 4096) tickets.delete(tickets.keys().next().value!);
    tickets.set(ticket, { pluginId, panelId, entry, nonce, expires, version: bundle.version });
    c.header('Cache-Control', 'no-store');
    return c.json({
      ticket,
      nonce,
      expiresAt: new Date(expires).toISOString(),
      entryUrl: '/plugin-ui/' + ticket + '/' + entry.split('/').map(encodeURIComponent).join('/'),
    } satisfies UiPanelTicketResponse);
  });

  // Only the authenticated host calls these routes. The iframe never uses a ticket as RPC credentials.
  // The protocol's plugin-scoped host routes omit panelId. The parent checks the sending
  // MessagePort's panel. If it also supplies a selector, enforce that exact panel here.
  function allowed(c: Context, permission: PluginUiPermission, requested?: unknown) {
    const pluginId = c.req.param('pluginId')!;
    const bundle = manager.getBundle(pluginId);
    if (!mounted(bundle) || updatingUi(pluginId)) return false;
    const ids = [c.req.header('X-O-Agent-Panel-Id'), c.req.query('panelId'), requested].filter(
      (v) => v !== undefined,
    );
    const candidates = panels(bundle).filter((p) => ids.every((id) => id === p.id));
    return candidates.some((p) => p.permissions.includes(permission));
  }
  app.post('/api/v2/ui-panels/:pluginId/invoke/:toolName', async (c) => {
    const { pluginId, toolName } = c.req.param();
    const body: unknown = await c.req.json().catch(() => null);
    if (
      !isObject(body) ||
      (body.args !== undefined && !isObject(body.args)) ||
      (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || !body.sessionId))
    )
      return c.json({ error: 'Invalid invocation' }, 400);
    const bundle = manager.getBundle(pluginId);
    if (!mounted(bundle) || !allowed(c, 'invoke_own_tools', body.panelId) || !bundle.tools.includes(toolName))
      return c.json({ error: 'Tool not permitted' }, 403);
    const session = typeof body.sessionId === 'string' ? store.getSession(body.sessionId) : undefined;
    if (body.sessionId && !session) return c.json({ error: 'Session not found' }, 404);
    if (session && session.executionNodeId !== ctx.config.runtimeId)
      return c.json({ error: 'Remote workspace unavailable' }, 403);
    const id = 'bundle.' + pluginId + '.' + toolName;
    const lease = kernel.acquireLease();
    let temp: string | undefined;
    try {
      const cap = lease.getCapability(id)?.contract;
      if (
        !cap ||
        cap.id !== id ||
        cap.name !== toolName ||
        cap.version !== bundle.version ||
        cap.status !== 'active' ||
        !cap.tags.includes(pluginId)
      )
        return c.json({ error: 'Tool not permitted' }, 403);
      // Panel RPC cannot present an interactive chat approval. Never execute a pending ask.
      if (session) {
        const check = evaluateToolApproval(session.permissionProfile, toolName, body.args ?? {}, cap.tier, {
          workspaceDir: session.workspaceDir, effect: cap.effectClass, external: cap.tags.includes('mcp'),
        });
        if (check.decision !== 'allow') return c.json({ error: check.reason }, 403);
      }
      // Without a session, even L3 tools see only a new, empty, disposable workspace.
      if (!session) temp = await mkdtemp(path.join(tmpdir(), 'oagent-panel-'));
      const current = manager.getBundle(pluginId);
      if (
        !mounted(current) ||
        current.version !== bundle.version ||
        kernel.currentEpoch !== lease.epoch ||
        !allowed(c, 'invoke_own_tools', body.panelId)
      )
        return c.json({ error: 'Plugin changed' }, 409);
      const result = await lease.invoke(id, body.args ?? {}, {
        taskId: session?.id ?? newId('ui'),
        sessionId: session?.id,
        runtimeId: ctx.config.runtimeId,
        workspaceDir: session?.workspaceDir ?? temp!,
        toolCallId: newId('call'),
        nodeId: pluginId,
        signal: c.req.raw.signal,
      });
      return c.json({ ok: true, output: result.output, summary: result.summary ?? '' });
    } catch (error) {
      return c.json({ error: 'Plugin invocation failed ' + redact(String(error)) }, 422);
    } finally {
      try {
        await lease.release();
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true });
      }
    }
  });

  const kv = store.plugins;
  const kvPath = '/api/v2/ui-panels/:pluginId/kv';
  app.get(kvPath, (c) => {
    if (!allowed(c, 'read_own_kv')) return c.json({ error: 'KV read denied' }, 403);
    const id = c.req.param('pluginId');
    return c.json({
      items: kv.kvList(id),
      bytesUsed: kv.kvUsageBytes(id),
      quotaBytes: DEFAULT_PLUGIN_KV_QUOTA_BYTES,
    });
  });
  app.get(kvPath + '/:key', (c) => {
    if (!allowed(c, 'read_own_kv')) return c.json({ error: 'KV read denied' }, 403);
    try {
      return c.json({ item: kv.kvGet(c.req.param('pluginId')!, c.req.param('key')!) ?? null });
    } catch (error) {
      return c.json({ error: 'KV read failed ' + redact(String(error)) }, 400);
    }
  });
  app.put(kvPath + '/:key', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (!isObject(body) || !Object.hasOwn(body, 'value')) return c.json({ error: 'Missing value' }, 400);
    if (!allowed(c, 'write_own_kv', body.panelId)) return c.json({ error: 'KV write denied' }, 403);
    try {
      return c.json({ item: kv.kvSet(c.req.param('pluginId')!, c.req.param('key')!, body.value) });
    } catch (error) {
      return /配额|上限/.test(String(error))
        ? c.json({ error: 'Plugin KV limit exceeded' }, 413)
        : c.json({ error: 'KV write failed ' + redact(String(error)) }, 400);
    }
  });
  app.delete(kvPath + '/:key', (c) => {
    if (!allowed(c, 'write_own_kv')) return c.json({ error: 'KV delete denied' }, 403);
    const id = c.req.param('pluginId')!,
      key = c.req.param('key')!;
    try {
      const removed = kv.kvDelete(id, key);
      if (kv.kvGet(id, key)) return c.json({ error: 'KV deletion not verified' }, 500);
      return c.json({ ok: removed });
    } catch (error) {
      return c.json({ error: 'KV deletion failed ' + redact(String(error)) }, 400);
    }
  });

  function secure(c: Context) {
    c.header('Content-Security-Policy', csp);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
  }
  app.get('/plugin-ui-sdk/bridge.js', (c) => {
    secure(c);
    return c.body(bridge, 200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  });
  app.get('/plugin-ui-sdk/theme.css', (c) => {
    secure(c);
    return c.body(themeCss, 200, { 'Content-Type': 'text/css; charset=utf-8' });
  });
  app.get('/plugin-ui/:ticket/*', async (c) => {
    secure(c);
    const key = c.req.param('ticket');
    const t = tickets.get(key);
    const denied = () => c.text('Forbidden', 403);
    if (!t || t.expires <= Date.now()) return denied();
    const bundle = manager.getBundle(t.pluginId);
    if (!mounted(bundle) || updatingUi(t.pluginId) || bundle.version !== t.version) return denied();
    const panel = panels(bundle).find((p) => p.id === t.panelId);
    if (!panel) return denied();
    try {
      const raw = new URL(c.req.url).pathname.slice(('/plugin-ui/' + key + '/').length);
      if (/%2f|%5c/i.test(raw)) return denied();
      const rel = decodeURIComponent(raw);
      if (modeOf(panel) === 'declarative')
        return rel === t.entry ? c.json(panel.declarativeSchema ?? null) : denied();
      const mime = uiMime(rel);
      const html = mime.startsWith('text/html');
      if (panel.entry !== t.entry || (html && rel !== t.entry)) return denied();
      const bytes = await readBundleFile(bundle.sourceDir, rel);
      const current = manager.getBundle(t.pluginId);
      if (
        updatingUi(t.pluginId) ||
        tickets.get(key) !== t ||
        t.expires <= Date.now() ||
        !mounted(current) ||
        current.version !== t.version
      )
        return denied();
      const headers = { 'Content-Type': mime };
      if (html) {
        const source = bytes.toString('utf8');
        scanUi(rel, source);
        const meta = '<meta name="o-agent-nonce" content="' + t.nonce + '">';
        return c.body(
          source.replace(/^(\s*<!doctype[^>]*>)?/i, (match) => match + meta),
          200,
          headers,
        );
      }
      return c.body(new Uint8Array(bytes), 200, headers);
    } catch (error) {
      console.warn('Plugin asset unavailable', redact(String(error)));
      return c.text('Not found', 404);
    }
  });
  // Keep malformed and normalized traversal URLs out of the SPA fallback.
  app.get('/plugin-ui/*', (c) => {
    secure(c);
    return c.text('Not found', 404);
  });
};
