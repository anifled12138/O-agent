import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pinnedFetch } from '@harness/kernel';
import type { UiPanelTicketResponse } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';

// Only the outgoing notification transport is replaced. The server issues and consumes real tickets.
vi.mock('@harness/kernel', async original => ({
  ...await original<typeof import('@harness/kernel')>(), pinnedFetch: vi.fn(),
}));

const auth = 'fixture-control-plane-only';
const secret = 'fixture-inbound-webhook';
let dataDir: string;
let server: HarnessServerApp;

async function start() {
  server = new HarnessServerApp({
    runtimeId: 'v415', runtimeKind: 'local', runtimeName: 'Isolation tests',
    dataDir, authToken: auth, masterSecret: 'fixture-master-secret-for-isolation',
  });
  await server.init();
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'v415-'));
  await start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

function api(url: string, method = 'GET', body?: unknown) {
  return server.app.request('/api/v2/' + url, {
    method, headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function bundle(name: string): PortablePluginBundlePackage {
  return {
    format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: {
      id: 'ext.' + name, name, description: 'Panel fixture', version: '1.0.0', apiVersion: 2,
      tools: [{ name: name + '_identify', entry: 'tools/id.js', tier: 'L1_FRAGMENT', description: 'Identify owner' }],
      uiPanels: [{
        id: name, title: name, slot: 'right_drawer_tab', renderMode: 'sandbox_html', entry: 'ui/index.html',
        permissions: ['read_own_kv', 'write_own_kv', 'invoke_own_tools'],
      }],
    },
    files: {
      'tools/id.js': '() => ({ owner: "' + name + '" })',
      'ui/index.html': '<!doctype html><html><body>' + name + '</body></html>',
    },
  };
}

describe('E: UI capabilities and plugin namespaces', () => {
  const a = 'ui-panels/ext.alpha';
  const b = 'ui-panels/ext.beta';
  const key = '/kv/theme';
  async function ticket(): Promise<UiPanelTicketResponse> {
    const res = await api(a + '/alpha/ticket', 'POST');
    expect(res.status).toBe(200);
    return await res.json() as UiPanelTicketResponse;
  }

  beforeEach(async () => {
    for (const name of ['alpha', 'beta']) {
      await server.pluginBundleManager.importBundle(bundle(name));
      expect(server.pluginBundleManager.getBundle('ext.' + name)?.lifecycleState).toBe('mounted');
    }
    await api(b + key, 'PUT', { value: 'blue', panelId: 'beta' });
    expect(server.store.plugins.kvGet('ext.beta', 'theme')?.value).toBe('blue');
  });

  it.each(['GET', 'PUT', 'DELETE'])('denies alpha panel %s on beta KV', async method => {
    const res = await api(b + key + '?panelId=alpha', method, method === 'PUT' ? { value: 'red' } : undefined);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('blue');
    expect(server.store.plugins.kvGet('ext.beta', 'theme')?.value).toBe('blue');
    expect(server.store.plugins.kvGet('ext.alpha', 'theme')).toBeUndefined();
  });

  it('separates identical keys through writes, restart and deletion', async () => {
    expect(await (await api(a + key)).json()).toEqual({ item: null });
    expect(await (await api(a + '/kv')).json()).toMatchObject({ items: [] });
    await api(a + key, 'PUT', { panelId: 'alpha', value: 'red' });
    await server.shutdown();
    await start();
    expect(await (await api(a + key)).json()).toMatchObject({ item: { value: 'red' } });
    expect(await (await api(b + key)).json()).toMatchObject({ item: { value: 'blue' } });
    await api(a + key, 'DELETE');
    expect(server.store.plugins.kvGet('ext.alpha', 'theme')).toBeUndefined();
    expect(await (await api(b + key)).json()).toMatchObject({ item: { value: 'blue' } });
  });

  it('dispatches only the mounted tool owned by the calling panel', async () => {
    const invoke = (plugin: string, panelId: string) => api(plugin + '/invoke/beta_identify', 'POST', { panelId });
    expect(await (await invoke(b, 'beta')).json()).toMatchObject({ output: { owner: 'beta' } });
    const acquire = vi.spyOn(server.kernel, 'acquireLease');
    expect((await invoke(a, 'alpha')).status).toBe(403);
    expect((await invoke(b, 'alpha')).status).toBe(403);
    expect(acquire).not.toHaveBeenCalled();
  });

  it('returns scoped HTML without exposing the host credential in content or headers', async () => {
    const t = await ticket();
    const res = await server.app.request(t.entryUrl);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain(t.nonce);
    expect(html).toContain('alpha');
    expect(html).not.toContain('beta');
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'none'");
    for (const value of [auth, 'HARNESS_AUTH_TOKEN']) {
      expect(html).not.toContain(value);
      expect(JSON.stringify([...res.headers])).not.toContain(value);
    }
  });

  it('rejects unknown tickets', async () => {
    expect((await server.app.request('/plugin-ui/invalid/ui/index.html')).status).toBe(403);
  });

  it('rejects tickets at the exact expiry time', async () => {
    const t = await ticket();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(t.expiresAt));
    expect((await server.app.request(t.entryUrl)).status).toBe(403);
  });

  it('keeps the previous ticket revoked after re-enabling its plugin', async () => {
    const old = await ticket();
    await server.pluginBundleManager.toggleBundle('ext.alpha', false);
    await server.pluginBundleManager.toggleBundle('ext.alpha', true);
    expect((await server.app.request(old.entryUrl)).status).toBe(403);
    expect(await (await server.app.request((await ticket()).entryUrl)).text()).toContain('alpha');
  });

  it.each(['plugin.json', 'tools/id.js', 'ui/../plugin.json', 'ui/..%2fplugin.json'])(
    'denies assets outside ui/ at %s', async asset => {
      const t = await ticket();
      const res = await server.app.request('/plugin-ui/' + t.ticket + '/' + asset);
      expect([400, 403, 404]).toContain(res.status);
      expect(await res.text()).not.toContain('ext.alpha');
    },
  );
});

describe('F: inbound verification and one-time delivery', () => {
  let sessionId: string;
  let hook: { id: string; webhookPath: string };
  let release: (() => void) | undefined;

  beforeEach(async () => {
    server.store.saveProvider({
      id: 'provider_mock', name: 'mock', kind: 'mock', baseUrl: 'mock://local', model: 'mock', contextWindow: 8192,
    }, server.vault.encrypt('fixture-provider-key'), true);
    const { session } = await (await api('sessions', 'POST', { title: 'Inbound' })).json() as { session: { id: string } };
    sessionId = session.id;
    // Keep the real inbox from draining while we verify the committed queue and trigger counter.
    release = server.runManager.reserveIdle(sessionId);
    const created = await api('ops/triggers', 'POST', {
      kind: 'webhook', sessionId, secret, promptTemplate: 'Review {{payload}}',
    });
    expect(created.status).toBe(200);
    hook = (await created.json() as { trigger: typeof hook }).trigger;
  });
  afterEach(() => {
    release?.();
    release = undefined;
  });

  function post(body: unknown, headers: Record<string, string>) {
    return server.app.request(hook.webhookPath, { method: 'POST', body: JSON.stringify(body), headers });
  }

  function signed(body: unknown) {
    const timestamp = String(Date.now());
    const signature = createHmac('sha256', secret).update(timestamp + '.test.' + JSON.stringify(body)).digest('hex');
    return { 'x-oagent-timestamp': timestamp, 'x-oagent-delivery': 'test', 'x-oagent-signature': 'sha256=' + signature };
  }

  function deliveries(count: number) {
    expect(server.store.ops.get('triggers', hook.id)?.view.triggerCount).toBe(count);
    const inbox = server.store.async.listPendingInbox(sessionId);
    expect(inbox).toHaveLength(count);
    return inbox;
  }

  it.each(['missing', 'mismatched'])('rejects a %s HMAC without claiming the delivery', async kind => {
    const payload = { event: 'deploy' };
    const headers: Record<string, string> = signed(payload);
    if (kind === 'missing') delete headers['x-oagent-signature'];
    else headers['x-oagent-signature'] = signed({ event: 'different' })['x-oagent-signature'];
    expect((await post(payload, headers)).status).toBe(401);
    deliveries(0);
    expect((await post(payload, signed(payload))).status).toBe(202);
    expect(deliveries(1)[0].message).toContain('deploy');
  });

  it.each(['event_id', 'update_id', 'signed delivery'])('queues one of ten simultaneous copies per %s', async kind => {
    const payload = kind === 'event_id' ? {
      schema: '2.0', header: { event_id: 'one', token: secret }, event: { message: { content: { text: 'notice' } } },
    } : kind === 'update_id' ? { update_id: 7, message: { text: 'notice' } } : { event: 'notice' };
    const headers: Record<string, string> = kind === 'signed delivery' ? signed(payload)
      : kind === 'update_id' ? { 'x-telegram-bot-api-secret-token': secret } : {};
    const responses = await Promise.all(Array.from({ length: 10 }, () => post(payload, headers)));
    expect(responses.map(r => r.status).sort()).toEqual([202, ...Array<number>(9).fill(409)]);
    const [item] = deliveries(1);
    expect(item.kind).toBe('follow_up');
    expect(item.message).toContain('notice');
    expect(item.message).not.toContain(secret);
    if (kind !== 'signed delivery') {
      // A different byte sequence with the same platform ID is still a duplicate.
      expect((await post({ ...payload, extra: true }, headers)).status).toBe(409);
      expect(deliveries(1)[0].id).toBe(item.id);
    }
  });

  it('rolls back a delivery claim when queue verification fails and accepts a retry', async () => {
    const payload = { event: 'retry' };
    const headers = signed(payload);
    const verify = vi.spyOn(server.runManager, 'listPendingSteering').mockReturnValueOnce([]);
    expect((await post(payload, headers)).status).toBe(500);
    verify.mockRestore();
    deliveries(0);
    expect((await post(payload, headers)).status).toBe(202);
    expect(deliveries(1)[0].message).toContain('retry');
  });

  it('allows link previews but consumes the decision exactly once', async () => {
    const send = vi.mocked(pinnedFetch).mockReset().mockResolvedValue(Response.json({ ok: true }));
    const channel = await api('ops/channels', 'POST', {
      kind: 'webhook', events: ['approval_required'], webhookUrl: 'https://notice.example/send',
      callbackBaseUrl: 'https://ops.example', secret: 'fixture-notification',
    });
    expect(channel.status).toBe(200);
    const pending = server.approvalBroker.request({
      sessionId, toolCallId: 'fixture-call', toolName: 'write_file', args: {}, reason: 'test',
    }, new AbortController().signal);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const { approvalUrl } = JSON.parse(send.mock.calls[0][1].body!) as { approvalUrl: string };
    expect(approvalUrl).toMatch(/^https:\/\/ops\.example\/ops\/callback\//);
    expect((await server.app.request(approvalUrl)).status).toBe(200);
    expect(server.approvalBroker.get(pending.approval.id)).toBeDefined();
    const decide = (decision: string) => server.app.request(approvalUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    expect((await decide('deny')).status).toBe(200);
    expect(await pending.promise).toBe('deny');
    expect((await decide('allow')).status).toBe(409);
    expect(server.approvalBroker.get(pending.approval.id)).toBeUndefined();
  });
});
