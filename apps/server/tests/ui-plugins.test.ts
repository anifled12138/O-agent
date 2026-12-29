import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import type { UiPanelTicketResponse } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';
import { evaluateToolApproval } from '../src/approval.js';

const token = 'test-harness-private-token-do-not-embed';
const base = '/api/v2/ui-panels';
const id = 'ext.metrics';
const uri = base + '/' + id;
let dir: string;
let server: HarnessServerApp;
function fixture(): PortablePluginBundlePackage {
  return {
    format: 'o-agent-plugin-bundle/v2',
    exportedAt: new Date().toISOString(),
    manifest: {
      id,
      name: 'Metrics',
      version: '1.0.0',
      description: 'UI fixture',
      apiVersion: 2,
      tools: [
        { name: 'metrics_sum', entry: 'tools/sum.js', description: 'Adds two numbers', tier: 'L1_FRAGMENT' },
      ],
      uiPanels: [
        {
          id: 'dashboard',
          title: 'Dashboard',
          slot: 'right_drawer_tab',
          renderMode: 'sandbox_html',
          entry: 'ui/index.html',
          permissions: ['read_own_kv', 'write_own_kv', 'invoke_own_tools', 'notify_toast'],
        },
        {
          id: 'summary',
          title: 'Summary',
          slot: 'topbar_widget',
          renderMode: 'declarative',
          permissions: ['read_own_kv'],
          declarativeSchema: { title: 'Overview', blocks: [{ kind: 'markdown', content: 'Totals' }] },
        },
      ],
    },
    files: {
      'ui/index.html':
        '<!doctype html><html><head><link rel="stylesheet" href="/plugin-ui-sdk/theme.css"><script src="/plugin-ui-sdk/bridge.js"></script></head><body>Dashboard</body></html>',
      'ui/panel.css': 'body { padding: 12px }',
      'tools/sum.js': 'input => ({total:input.a+input.b})',
    },
  };
}
async function start() {
  server = new HarnessServerApp({
    dataDir: dir,
    runtimeId: 'ui-test',
    runtimeKind: 'local',
    runtimeName: 'UI Test',
    authToken: token,
    masterSecret: 'test-master-secret-long-enough-0000',
  });
  await server.init();
}
const api = (url: string, method = 'GET', body?: unknown) =>
  server.app.request(url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function ticket(panel = 'dashboard'): Promise<UiPanelTicketResponse> {
  const res = await api(uri + '/' + panel + '/ticket', 'POST');
  expect(res.status).toBe(200);
  return (await res.json()) as UiPanelTicketResponse;
}
async function tool(name: string, args: Record<string, unknown>) {
  const lease = server.kernel.acquireLease();
  try {
    return await lease.invoke(name, args, {
      taskId: 'ui',
      nodeId: 'n',
      toolCallId: 'call',
      runtimeId: 'ui-test',
      workspaceDir: dir,
    });
  } finally {
    await lease.release();
  }
}
const create = (pkg: PortablePluginBundlePackage) =>
  tool('create_ui_plugin_bundle', { manifest: pkg.manifest, files: pkg.files });
const update = (args: Record<string, unknown>) => tool('update_ui_plugin_ui', { pluginId: id, ...args });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ui-plugins-test-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('UI host', () => {
  it('protects the control plane and hot-pushes complete snapshots even for UI-only bundles', async () => {
    expect((await server.app.request(base)).status).toBe(401);
    const initial = (await (await api(base)).json()) as { epoch: number };
    const response = await api(base + '/events');
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await next()).toContain(': connected');
    const pkg = fixture();
    pkg.manifest.tools = [];
    const result = await api('/api/v2/plugin-bundles/import', 'POST', pkg);
    expect(result.status).toBe(200);
    const frame = await next();
    expect(frame).toContain('event: plugin_ui_changed');
    const event = JSON.parse(frame.split('data: ')[1]);
    expect(event).toMatchObject({
      pluginId: id,
      kind: 'loaded',
      panels: [
        { panelId: 'dashboard', renderMode: 'sandbox_html' },
        { panelId: 'summary', renderMode: 'declarative' },
      ],
    });
    expect(event.epoch).toBeGreaterThan(initial.epoch);
    expect(await (await api(base)).json()).toEqual({ epoch: event.epoch, panels: event.panels });
    expect(frame).not.toContain(dir);
    await server.pluginBundleManager.toggleBundle(id, false);
    expect(JSON.parse((await next()).split('data: ')[1])).toMatchObject({ kind: 'toggled', panels: [] });
    expect((await api(uri + '/dashboard/ticket', 'POST')).status).toBe(404);
    expect(await (await api(base)).json()).toMatchObject({ panels: [] });
    await reader.cancel();
    await server.pluginBundleManager.toggleBundle(id, true);
  });

  it('issues path-limited read-only tickets, expires them, and revokes them on same-version reload and unload', async () => {
    const pkg = fixture();
    const loaded = await server.pluginBundleManager.importBundle(pkg);
    const t = await ticket();
    expect(t.entryUrl).toBe('/plugin-ui/' + t.ticket + '/ui/index.html');
    expect(Date.parse(t.expiresAt) - Date.now()).toBeGreaterThan(599000);
    expect(t.nonce).not.toEqual(t.ticket);
    expect((await ticket()).nonce).not.toEqual(t.nonce);
    const html = await server.app.request(t.entryUrl);
    expect(html.status).toBe(200);
    expect(html.headers.get('content-type')).toContain('text/html');
    expect(html.headers.get('content-security-policy')).toContain(
      "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-ancestors 'self'",
    );
    expect(html.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(html.headers.get('x-content-type-options')).toBe('nosniff');
    expect(html.headers.get('cache-control')).toBe('no-store');
    const source = await html.text();
    expect(source).toContain('Dashboard');
    expect(source).toContain(t.nonce);
    expect(source).not.toContain(token);
    const root = '/plugin-ui/' + t.ticket + '/';
    expect((await server.app.request(root + 'ui/panel.css')).headers.get('content-type')).toContain('text/css');
    await mkdir(path.join(loaded.sourceDir, 'assets'));
    await writeFile(path.join(loaded.sourceDir, 'assets', 'secret.txt'), 'private');
    await symlink(
      path.join(loaded.sourceDir, 'assets'),
      path.join(loaded.sourceDir, 'ui', 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    for (const bad of [
      'plugin.json',
      'tools/sum.js',
      'ui/../plugin.json',
      '../plugin.json',
      'ui/..%2fplugin.json',
      'ui/%252e%252e%252fplugin.json',
      'ui/link/secret.txt',
      'ui/index.html%00',
      'ui/index.html%3Astream',
    ]) {
      expect([403, 404]).toContain((await server.app.request(root + bad)).status);
    }
    // Remove injected traversal test symlink so the immutable archive passes SHA-256 verification.
    await rm(path.join(loaded.sourceDir, 'ui', 'link'), { recursive: true, force: true });
    await rm(path.join(loaded.sourceDir, 'assets'), { recursive: true, force: true });
    expect(
      (await server.app.request(uri + '/kv', { headers: { Authorization: 'Bearer ' + t.ticket } })).status,
    ).toBe(401);
    const native = await ticket('summary');
    expect(await (await server.app.request(native.entryUrl)).json()).toEqual(
      pkg.manifest.uiPanels![1].declarativeSchema,
    );
    expect((await server.app.request('/plugin-ui/' + native.ticket + '/ui/index.html')).status).toBe(403);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(t.expiresAt));
    expect((await server.app.request(t.entryUrl)).status).toBe(403);
    now.mockRestore();
    const old = await ticket();
    pkg.manifest.version = '1.0.1';
    await server.pluginBundleManager.importBundle(pkg);
    expect((await server.app.request(old.entryUrl)).status).toBe(403);
    const upgraded = await ticket();
    await server.pluginBundleManager.rollback(id, '1.0.0');
    expect((await server.app.request(upgraded.entryUrl)).status).toBe(403);
    const newer = await ticket();
    pkg.manifest.version = '2.0.0';
    await server.pluginBundleManager.importBundle(pkg);
    expect((await server.app.request(newer.entryUrl)).status).toBe(403);
    const disabled = await ticket();
    await server.pluginBundleManager.toggleBundle(id, false);
    await server.pluginBundleManager.toggleBundle(id, true);
    expect((await server.app.request(disabled.entryUrl)).status).toBe(403);
    const deleted = await ticket();
    await server.pluginBundleManager.deleteBundle(id);
    expect((await server.app.request(deleted.entryUrl)).status).toBe(403);
  });

  it('pins the precise bundle contract and releases the lease on success, denial and error', async () => {
    await server.pluginBundleManager.importBundle(fixture());
    const other = fixture();
    other.manifest.id = 'ext.other';
    other.manifest.tools![0].name = 'other_sum';
    await server.pluginBundleManager.importBundle(other);
    const invoke = (name: string, body: unknown = { args: { a: 7, b: 2 } }) =>
      api(uri + '/invoke/' + name, 'POST', body);
    const initial = server.kernel.activeLeaseCount;
    expect(await (await invoke('metrics_sum')).json()).toMatchObject({ ok: true, output: { total: 9 } });
    for (const name of ['other_sum', 'read_file', 'bundle.ext.other.other_sum', 'metrics_sum?panelId=summary'])
      expect((await invoke(name)).status).toBe(403);
    expect((await invoke('metrics_sum', { args: [] })).status).toBe(400);
    expect((await invoke('metrics_sum', { sessionId: 'missing' })).status).toBe(404);
    const broken = fixture();
    broken.manifest.version = '1.0.1';
    broken.files['tools/sum.js'] = 'input=>{throw Error("deliberate")}';
    await server.pluginBundleManager.importBundle(broken);
    expect((await invoke('metrics_sum')).status).toBe(422);
    expect(server.kernel.activeLeaseCount).toBe(initial);
    broken.manifest.version = '1.0.2';
    broken.manifest.uiPanels![0].permissions = [];
    await server.pluginBundleManager.importBundle(broken);
    expect((await invoke('metrics_sum')).status).toBe(403);
  });

  it('persists isolated KV across restart, verifies writes and enforces permissions and quota', async () => {
    await server.pluginBundleManager.importBundle(fixture());
    const url = uri + '/kv/filter';
    const value = { active: true, tags: ['a', 'b'] };
    expect((await api(url + '?panelId=summary', 'PUT', { value })).status).toBe(403);
    expect((await api(url, 'PUT', {})).status).toBe(400);
    expect(await (await api(url, 'PUT', { value })).json()).toMatchObject({ item: { key: 'filter', value } });
    expect((await api(url, 'PUT', { value: 'a'.repeat(512 * 1024) })).status).toBe(413);
    expect(server.store.plugins.kvGet('ext.other', 'filter')).toBeUndefined();
    await server.shutdown();
    await start();
    expect(await (await api(url)).json()).toMatchObject({ item: { value } });
    expect(await (await api(uri + '/kv')).json()).toMatchObject({
      items: [{ key: 'filter', value }],
      bytesUsed: Buffer.byteLength(JSON.stringify(value)),
      quotaBytes: 5 * 1024 * 1024,
    });
    expect(await (await api(url, 'DELETE')).json()).toEqual({ ok: true });
    expect(await (await api(url)).json()).toEqual({ item: null });
    expect(server.store.plugins.kvUsageBytes(id)).toBe(0);
    expect(await (await api(url, 'DELETE')).json()).toEqual({ ok: false });
    await server.pluginBundleManager.toggleBundle(id, false);
    expect((await api(url, 'PUT', { value })).status).toBe(403);
  });

  it('audits AI-created files, mounts L1/L3 tools, and restores both UI and tools if a reload fails', async () => {
    expect(server.pluginCenter.isEnabled('core:ui-plugin-host')).toBe(true);
    for (const name of ['create_ui_plugin_bundle', 'update_ui_plugin_ui']) {
      const cap = server.kernel.listActiveCapabilities().find((c) => c.name === name)!;
      expect(cap.effectClass).toBe('compensatable');
      expect(
        evaluateToolApproval('workspace_auto', name, {}, cap.tier, { effect: cap.effectClass }).decision,
      ).toBe('ask');
    }
    const pkg = fixture();
    for (const html of [
      '<script src="https://example.org/api.js"></script>',
      "<ScRiPt SRC = '//example.org/api.js'>",
      '<iframe>',
      '<object>',
      '<embed>',
      '界'.repeat(180000),
    ]) {
      await expect(create({ ...pkg, files: { ...pkg.files, 'ui/index.html': html } })).rejects.toThrow();
    }
    await expect(create({ ...pkg, files: { ...pkg.files, 'ui/../outside.js': 'bad' } })).rejects.toThrow();
    await expect(
      create({ ...pkg, files: { ...pkg.files, 'tools/sum.js': 'input=>process.env' } }),
    ).rejects.toThrow(/审计/);
    const big = { ...pkg.files };
    for (let i = 0; i < 4; i++) big['ui/data' + i + '.txt'] = 's'.repeat(512 * 1024);
    await expect(create({ ...pkg, files: big })).rejects.toThrow(/2 MiB/);
    expect(server.pluginBundleManager.getBundle(id)).toBeUndefined();
    pkg.manifest.tools!.push({
      name: 'metrics_l3',
      description: 'Brokered',
      entry: 'tools/three.js',
      tier: 'L3_RELEASE',
    });
    pkg.files['tools/three.js'] = 'async (input,broker) => ({value:input.value})';
    expect((await create(pkg)).output).toMatchObject({ ok: true, pluginId: id, lifecycleState: 'mounted' });
    expect(await (await api(uri + '/invoke/metrics_l3', 'POST', { args: { value: 5 } })).json()).toMatchObject({
      output: { value: 5 },
    });
    const { session } = await (await api('/api/v2/sessions', 'POST', {})).json() as {session: {id: string}};
    const invoke = () => api(uri + '/invoke/metrics_l3', 'POST', { sessionId: session.id, args: { value: 7 } });
    expect((await invoke()).status).toBe(403);
    server.store.saveSession({ ...server.store.getSession(session.id)!, permissionProfile: 'full_auto' });
    expect(await (await invoke()).json()).toMatchObject({ output: { value: 7 } });
    await expect(update({ files: { 'tools/sum.js': 'bad' } })).rejects.toThrow();
    const old = await ticket();
    const updated = '<html><body>Updated UI</body></html>';
    await update({
      files: { 'ui/index.html': updated },
      uiPanels: pkg.manifest.uiPanels!.map((p) => ({ ...p, title: 'Updated' })),
    });
    expect((await server.app.request(old.entryUrl)).status).toBe(403);
    expect(await (await server.app.request((await ticket()).entryUrl)).text()).toContain('Updated UI');
    const manager = server.pluginBundleManager;
    const original = manager.importBundle.bind(manager);
    const fault = vi.spyOn(manager, 'importBundle').mockImplementationOnce(async (input) => {
      await original(input);
      throw Error('post-mount fault');
    });
    await expect(update({ files: { 'ui/index.html': 'broken', 'ui/new.css': 'broken' } })).rejects.toThrow(
      'post-mount fault',
    );
    fault.mockRestore();
    const restored = manager.getBundle(id)!;
    expect(restored.uiPanels[0].title).toBe('Updated');
    expect(await readFile(path.join(restored.sourceDir, 'ui/index.html'), 'utf8')).toBe(updated);
    expect(existsSync(path.join(restored.sourceDir, 'ui/new.css'))).toBe(false);
    expect(await (await server.app.request((await ticket()).entryUrl)).text()).toContain('Updated UI');
    expect(await (await api(uri + '/invoke/metrics_sum', 'POST', { args: { a: 3, b: 4 } })).json()).toMatchObject({
      output: { total: 7 },
    });
  });
});

it('sends a 15-second heartbeat and closes on abort', async () => {
  await server.shutdown();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  await start();
  const abort = new AbortController();
  const res = await server.app.request(base + '/events', {
    headers: { Authorization: 'Bearer ' + token },
    signal: abort.signal,
  });
  const reader = res.body!.getReader();
  await reader.read();
  vi.advanceTimersByTime(15000);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(': heartbeat');
  abort.abort();
  expect((await reader.read()).done).toBe(true);
});

it('rejects suspended imports and rolls back a partially written new bundle', async () => {
  const pkg = fixture();
  pkg.manifest.requires = ['missing-dependency'];
  await expect(create(pkg)).rejects.toThrow(/缺少已挂载依赖|验证失败/);
  expect(server.pluginBundleManager.getBundle(id)).toBeUndefined();
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  expect(existsSync(path.join(dir, 'plugins', id))).toBe(false);
  await create(fixture());
  const t = await ticket();
  expect(await (await server.app.request(t.entryUrl)).text()).toContain('Dashboard');
});

const chrome = [
  process.env.HARNESS_BROWSER_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p): p is string => Boolean(p && existsSync(p)));

it.runIf(!!chrome || process.env.HARNESS_BROWSER_E2E === '1')(
  'binds the SDK to a nonce-verified parent MessagePort in an opaque Chromium sandbox',
  async () => {
    const pkg = fixture();
    pkg.files['ui/index.html'] +=
      '<script>OAgentBridge.getContext().then(async ctx=>{' +
      'await OAgentBridge.invokeTool("metrics_sum",{a:2,b:3});' +
      'await OAgentBridge.kv.set("k",7);await OAgentBridge.kv.get("k");await OAgentBridge.kv.delete("k");' +
      'await OAgentBridge.openWorkspaceFile("notes.txt");await OAgentBridge.requestChatPrompt("hello");' +
      'document.body.style.height="345px";' +
      'let blocked=false;try{await fetch("/api/v2/health")}catch{blocked=true}' +
      'await OAgentBridge.toast([ctx.panelId,window.origin,blocked,getComputedStyle(document.body).getPropertyValue("--oa-bg").trim()].join(","));' +
      '})</script>';
    await server.pluginBundleManager.importBundle(pkg);
    const t = await ticket();
    const handler = getRequestListener(server.app.fetch);
    const listener = createServer((req, res) => {
      if (req.url !== '/host') return handler(req, res);
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><body><main id="state">waiting</main></body>');
    });
    const browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
    try {
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const address = listener.address();
      if (!address || typeof address === 'string') throw Error('Missing address');
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const requests: string[] = [];
      page.on('request', (r) => requests.push(r.url()));
      await page.goto('http://127.0.0.1:' + address.port + '/host');
      // Use plain browser JS so this server-only test does not require DOM types.
      await page.evaluate(`(() => {
      const protocol='o-agent-ui-bridge/v1';
      const f=document.createElement('iframe');
      f.sandbox='allow-scripts';
      f.src=${JSON.stringify(t.entryUrl)};
      const nonce=${JSON.stringify(t.nonce)};
      window.received=[];
      f.onload=()=>{
        for(const key of ['invalid',nonce]){
          const {port1,port2}=new MessageChannel();
          port1.onmessage=({data})=>{
            if (key!==nonce) window.rejectedPortUsed=true;
            window.received.push(data);
            if(data.type==='bridge:ready'){
              port1.postMessage({protocol,type:'host:theme',theme:'dark'});
            } else {
              if(data.method==='host.toast') document.querySelector('#state').textContent=data.params.message;
              port1.postMessage({protocol,id:data.id,ok:true,result:{panelId:'dashboard',theme:'dark'}});
            }
          };
          f.contentWindow.postMessage({protocol,type:'bridge:init',nonce:key},'*',[port2]);
        }
      };
      document.body.append(f);
    })()`);
      await page.waitForFunction(
        'window.received.some(m=>m.method==="host.toast") && window.received.some(m=>m.method==="host.resize" && m.params.height===345)',
      );
      expect(await page.evaluate('!!window.rejectedPortUsed')).toBe(false);
      expect(await page.locator('#state').textContent()).toBe('dashboard,null,true,#161a21');
      const events = await page.evaluate('window.received');
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'bridge:ready', nonce: t.nonce }),
          expect.objectContaining({ method: 'host.openWorkspaceFile', params: { relPath: 'notes.txt' } }),
          expect.objectContaining({
            method: 'plugin.invokeTool',
            params: { toolName: 'metrics_sum', args: { a: 2, b: 3 } },
          }),
          expect.objectContaining({ method: 'host.requestChatPrompt', params: { prompt: 'hello' } }),
          ...['plugin.kv.get', 'plugin.kv.set', 'plugin.kv.delete'].map((method) =>
            expect.objectContaining({ method }),
          ),
        ]),
      );
      expect(JSON.stringify({ events, requests })).not.toContain(token);
    } finally {
      await browser.close();
      listener.closeAllConnections();
      listener.close();
    }
  },
);
