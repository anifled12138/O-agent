import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionRequest } from '@harness/provider';
import { estimateTextTokens } from '@harness/runtime';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { packageFiles, prepare } from '../src/plugin-bundle-archive.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';
import { BundleRuntime } from '../src/plugin-bundle-runtime.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let server: HarnessServerApp;
const authToken = 'mcp-test-token';
async function start() {
  server = new HarnessServerApp({
    dataDir: dir, runtimeId: 'drain', runtimeName: 'test', runtimeKind: 'local', authToken, masterSecret: 'test-secret',
  });
  await server.init();
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mcp-drain-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const ctx = () => ({ taskId: 't', nodeId: 'n', runtimeId: 'drain', workspaceDir: dir, toolCallId: 'c' });
async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try { return (await lease.invoke(name, args, ctx())).output; }
  finally { await lease.release(); }
}
const api = (path: string, body?: object) => server.app.request(path, {
  method: body ? 'POST' : 'GET',
  headers: { authorization: 'Bearer ' + authToken, 'content-type': 'application/json' },
  body: body && JSON.stringify(body),
});
const status = () => server.mcpManager.listServers()[0];
const mounted = (name: string) => server.kernel.listActiveCapabilities().find(c => c.name === name);
const wait = (check: () => void) => vi.waitFor(check, { interval: 10, timeout: 8000 });

const script = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const file = __filename + '.pids';
const version = fs.existsSync(file) ? 'v2' : 'v1';
fs.appendFileSync(file, process.pid + '\n');
if (fs.existsSync(__filename + '.down')) process.exit(1);
let state = 'normal';
const send = msg => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...msg}) + '\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (!id) return;
  let result;
  if (method === 'initialize') result = {
    protocolVersion: '2025-11-25', capabilities: { tools: { listChanged:true }, resources:{}, prompts:{} }
  };
  if (method === 'resources/list') result = { resources:[{ name:'doc', uri:'test://doc' }] };
  if (method === 'resources/read') result = { contents:[{ uri:params.uri, text:'hello' }] };
  if (method === 'prompts/list') result = { prompts:[{ name:'greet', arguments:[{ name:'who', required:true }] }] };
  if (method === 'prompts/get') result = {
    messages:[{ role:'user', content:{ type:'text', text:'Hi ' + params.arguments.who } }]
  };
  if (method === 'tools/list') {
    const tools = [{name:'change'}, {name:version}];
    if (state === 'invalid') tools.push({name:version});
    if (state === 'hot') {
      tools.pop();
      tools.push({name:'added'}, {name:'change2'});
      tools[0].inputSchema = {type:'object', required:['next'], properties:{ next:{type:'string'} }};
    }
    result = { tools };
  }
  if (method === 'tools/call') {
    if (params.name === 'change') {
      state = params.arguments.next;
      send({ method:'notifications/tools/list_changed' });
    }
    result = { content:[{type:'text',text:params.name}], pid:process.pid };
  }
  send({ id, result });
});
`;

async function configure() {
  const file = join(dir, 'fixture.cjs');
  await writeFile(file, script);
  await server.mcpManager.upsertServer({
    id: 'fixture', transport: 'stdio', name: 'Example', command: process.execPath, args: [file],
  });
  return file;
}

it('discovers advertised resources and prompts through the manager and authenticated routes', async () => {
  await configure();
  const manager = server.mcpManager;
  const base = '/api/v2/mcp/fixture/';
  const uri = 'test://doc';
  const args = { who: 'Ada' };
  const resource = { contents: [{ uri, text: 'hello' }] };
  const prompt = { messages: [{ role: 'user', content: { type: 'text', text: 'Hi Ada' } }] };
  expect(manager.listResources('fixture')).toMatchObject([{ uri, serverId: 'fixture' }]);
  expect(manager.listPrompts('fixture')).toMatchObject([{ name: 'greet', serverId: 'fixture' }]);
  expect(await manager.readResource('fixture', uri)).toEqual(resource);
  expect(await manager.getPrompt('fixture', 'greet', args)).toEqual(prompt);
  for (const key of ['resources', 'prompts']) {
    expect((await server.app.request(base + key)).status).toBe(401);
    expect((await server.app.request(base + key + '?token=' + authToken)).status).toBe(401);
    const expected = key === 'resources' ? manager.listResources('fixture') : manager.listPrompts('fixture');
    for (const prefix of [base, '/api/v2/mcp/servers/fixture/'])
      expect(await (await api(prefix + key)).json()).toEqual({ [key]: expected });
  }
  expect(await (await api(base + 'resources/read', { uri })).json()).toEqual(resource);
  expect(await (await api(base + 'prompts/get', { name: 'greet', arguments: args })).json()).toEqual(prompt);
  expect((await api(base + 'resources/read', { uri: 'test://other' })).status).toBe(400);
  expect((await api(base + 'prompts/get', { name: 'greet' })).status).toBe(400);
  expect(await invoke('mcp_read_fixture', { uri })).toEqual(resource);
  expect(await invoke('mcp_prompt_fixture', { name: 'greet', arguments: args })).toEqual(prompt);
});

it('backs off on real process loss, re-discovers tools, and commits only valid live schema changes', async () => {
  await configure();
  const first = await invoke('v1');
  expect(first.content).toEqual([{ type: 'text', text: 'v1' }]);
  const killed = Date.now();
  process.kill(Number(first.pid), 'SIGKILL');
  await wait(() => expect(status()).toMatchObject({
    health: 'reconnecting', lastDisconnectedAt: expect.any(String), lastError: expect.any(String),
  }));
  await wait(() => expect(status().health).toBe('healthy'));
  expect(Date.now() - killed).toBeGreaterThanOrEqual(200);
  expect(status().reconnectCount).toBeGreaterThanOrEqual(1);
  expect(mounted('v1')).toBeUndefined();
  const second = await invoke('v2');
  expect(second.pid).not.toBe(first.pid);
  expect(second.content).toEqual([{ type: 'text', text: 'v2' }]);
  await invoke('change', { next: 'invalid' });
  await wait(() => expect(status().health).toBe('error'));
  expect(await invoke('v2')).toEqual(second);
  const stale = server.kernel.acquireLease();
  try {
    await invoke('change', { next: 'hot' });
    await wait(() => expect(mounted('added')).toMatchObject({ exposure: 'deferred' }));
    expect(status().health).toBe('healthy');
    expect(mounted('v2')).toBeUndefined();
    expect((await invoke('added')).pid).toBe(second.pid);
    await expect(invoke('change')).rejects.toThrow('Invalid inputSchema');
    await expect(stale.invoke('v2', {}, ctx())).rejects.toThrow('changed');
  } finally { await stale.release(); }
  await server.mcpManager.refreshServer('fixture');
  expect(mounted('added')).toBeUndefined();
  expect((await invoke('v2')).pid).not.toBe(second.pid);
});

it.each(['disable', 'delete', 'shutdown'])('cancels pending retries on %s', async action => {
  const file = await configure();
  await writeFile(file + '.down', '');
  process.kill(Number((await invoke('v1')).pid), 'SIGKILL');
  await wait(() => expect(status()).toMatchObject({
    health: 'reconnecting', reconnectCount: 1, lastError: 'MCP connection failed',
  }));
  const manager = server.mcpManager;
  if (action === 'disable') expect((await manager.toggleServer('fixture', false)).health).toBe('disabled');
  if (action === 'delete') {
    await manager.deleteServer('fixture');
    expect(manager.listServers()).toEqual([]);
  }
  if (action === 'shutdown') await manager.shutdown();
  const pids = await readFile(file + '.pids', 'utf8');
  await delay(650);
  expect(await readFile(file + '.pids', 'utf8')).toBe(pids);
  expect(server.kernel.getPluginState('mcp:fixture')).toBe('unmounted');
});

it('restores the prior stdio config on spawn failure and reaps its process on server restart', async () => {
  await configure();
  await expect(server.mcpManager.upsertServer({
    id: 'fixture', name: 'bad', transport: 'stdio', command: join(dir, 'missing'),
  })).rejects.toThrow('configuration rejected');
  const pid = Number((await invoke('v2')).pid);
  await server.shutdown();
  expect(() => process.kill(pid, 0)).toThrow();
  await start();
  expect(status()).toMatchObject({ name: 'Example', health: 'healthy' });
  expect((await invoke('v2')).pid).not.toBe(pid);
});

it.each(['http', 'sse'] as const)('receives %s notifications and reopens a dropped stream', async transport => {
  let stream: ServerResponse | undefined;
  let revision = 0;
  const legacy = transport === 'sse';
  const remote = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-only') return res.writeHead(401).end();
    if (req.method === 'GET') {
      if (!legacy && req.headers['mcp-session-id'] !== 'session') return res.writeHead(400).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      stream = res;
      res.write(legacy ? 'event: endpoint\r\ndata: /messages?sessionId=abc\r\n\r\n' : ': listening\n\n');
      return;
    }
    if (req.url !== (legacy ? '/messages?sessionId=abc' : '/mcp')) return res.writeHead(404).end();
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const { method, id } = JSON.parse(body);
      if (id === undefined) return res.writeHead(202).end();
      const result = method === 'initialize' ? { protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } } }
        : method === 'tools/list' ? { tools: [{ name: 'remote_' + revision }] } : { revision };
      const data = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (legacy) {
        stream!.write('event: message\ndata: ' + data + '\n\n');
        res.writeHead(202).end();
      } else if (method === 'initialize') {
        res.writeHead(200, { 'mcp-session-id': 'session', 'content-type': 'application/json' }).end(data);
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + data + '\n\n');
      }
    });
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  try {
    const address = remote.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const url = 'http://127.0.0.1:' + address.port + '/mcp';
    const view = await server.mcpManager.upsertServer({ id: 'net', name: 'net', transport, url, bearerToken: 'test-only' });
    expect(view.transport).toBe(transport);
    expect(await (await api('/api/v2/mcp/servers')).json()).toMatchObject({ servers: [{ transport }] });
    expect(await invoke('remote_0')).toEqual({ revision: 0 });
    await wait(() => expect(stream).toBeDefined());
    revision++;
    stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    await wait(() => expect(mounted('remote_1')).toBeDefined());
    expect(mounted('remote_0')).toBeUndefined();
    revision++;
    stream!.end();
    await wait(() => expect(mounted('remote_2')).toBeDefined());
    expect(status().reconnectCount).toBeGreaterThanOrEqual(1);
    expect(await invoke('remote_2')).toEqual({ revision });
  } finally {
    await server.mcpManager.shutdown();
    remote.closeAllConnections();
    await new Promise<void>(resolve => remote.close(() => resolve()));
  }
});

const plugin = 'ext.drain';
function bundle(version: string): PortablePluginBundlePackage {
  return {
    format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: {
      apiVersion: 2, id: plugin, name: 'Drain', version, description: 'Drain fixture',
      tools: [{ name: 'slow_work', description: 'Work', entry: 'tools/work.js', tier: 'L1_FRAGMENT',
        permissions: { timeoutMs: 10000 } }],
      uiPanels: [{ id: 'panel', title: 'Versions', slot: 'right_drawer_tab', renderMode: 'sandbox_html',
        permissions: [], entry: 'ui/index.html' }],
    },
    files: {
      'ui/index.html': '<!doctype html><p>' + version + '</p>',
      'tools/work.js': `input => {
        let checksum = 0;
        for (let i = 0; i < input.work; i++) checksum = (checksum + i) % 65521;
        return { version: '${version}', checksum };
      }`,
    },
  };
}

async function ticket() {
  const res = await api('/api/v2/ui-panels/' + plugin + '/panel/ticket', {});
  expect(res.status).toBe(200);
  return (await res.json() as { entryUrl: string }).entryUrl;
}

it('drains three L1 calls before committing the upgrade, retires pinned leases and revokes all tickets', async () => {
  const manager = server.pluginBundleManager;
  await manager.importBundle(bundle('1.0.0'));
  const tickets = [await ticket(), await ticket()];
  for (const url of tickets) expect(await (await server.app.request(url)).text()).toContain('1.0.0');
  const pinned = server.kernel.acquireLease();
  const events: string[] = [];
  const unsubscribe = manager.subscribe(event => events.push(event.kind));
  try {
    // Start the real workers at the handoff, after variable archive I/O and
    // immediately before the outgoing release closes admission.
    const unmount = BundleRuntime.prototype.unmount;
    const calls: Promise<unknown>[] = [];
    vi.spyOn(BundleRuntime.prototype, 'unmount').mockImplementationOnce(function (this: BundleRuntime, id) {
      for (let i = 0; i < 3; i++) {
        calls.push(invoke('slow_work', { work: 45_000_000 + i }).then(output => {
          events.push('call');
          return output.version;
        }));
      }
      const draining = unmount.call(this, id);
      events.push('draining');
      return draining;
    });
    const upgrade = manager.importBundle(bundle('1.1.0'));
    await wait(() => expect(events[0]).toBe('draining'));
    await expect(pinned.invoke('slow_work', {}, ctx())).rejects.toThrow('draining');
    expect(await Promise.all(calls)).toEqual(['1.0.0', '1.0.0', '1.0.0']);
    expect((await upgrade).version).toBe('1.1.0');
    expect(events).toEqual(['draining', 'call', 'call', 'call', 'upgraded']);
    expect((await invoke('slow_work')).version).toBe('1.1.0');
    for (const url of tickets) expect((await server.app.request(url)).status).toBe(403);
    const next = await ticket();
    expect(await (await server.app.request(next)).text()).toContain('1.1.0');
    await manager.rollback(plugin, '1.0.0');
    expect((await server.app.request(next)).status).toBe(403);
    expect((await invoke('slow_work')).version).toBe('1.0.0');
    await expect(pinned.invoke('slow_work', {}, ctx())).rejects.toThrow('retired');
    for (const url of tickets) expect((await server.app.request(url)).status).toBe(403);
  } finally {
    unsubscribe();
    await pinned.release();
  }
});

it('restores a failed upgrade durably and drains before disable', async () => {
  const manager = server.pluginBundleManager;
  await manager.importBundle(bundle('1.0.0'));
  vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(new Error('injected failure'));
  await expect(manager.importBundle(bundle('1.1.0'))).rejects.toThrow('injected failure');
  expect(manager.lifecycle(plugin).activeVersion).toBe('1.0.0');
  expect((await invoke('slow_work')).version).toBe('1.0.0');
  await server.shutdown();
  await start();
  expect((await invoke('slow_work')).version).toBe('1.0.0');
  const url = await ticket();
  const events: string[] = [];
  const pending = invoke('slow_work', { work: 50_000_000 }).then(result => events.push(String(result.version)));
  await server.pluginBundleManager.toggleBundle(plugin, false);
  expect(events).toEqual(['1.0.0']);
  await pending;
  expect(mounted('slow_work')).toBeUndefined();
  expect((await server.app.request(url)).status).toBe(403);
});

it('bounds the drain wait without aborting the already admitted sandbox worker', async () => {
  const rec = prepare(packageFiles(bundle('1.0.0')), dir);
  const runtime = new BundleRuntime(server.kernel, server.store, new Map([[plugin, rec]]), server.vault, 1);
  await runtime.mountRecord(rec);
  const warning = vi.spyOn(console, 'warn');
  const pending = invoke('slow_work', { work: 45_000_000 });
  await runtime.unmount(plugin);
  expect(warning).toHaveBeenCalledWith('Plugin drain timed out', plugin, 1);
  expect(mounted('slow_work')).toBeUndefined();
  expect((await pending).version).toBe('1.0.0');
});

it('keeps external tools out of the first model request within both core budgets', async () => {
  await configure();
  await server.pluginBundleManager.importBundle(bundle('1.0.0'));
  const response = await api('/api/v2/sessions', { workspaceDir: join(dir, 'workspace') });
  const { session } = await response.json() as { session: ChatSession };
  const requests: CompletionRequest[] = [];
  const modelClient = new MockModelClient(request => {
    requests.push(request);
    return { content: 'done', model: 'mock', latencyMs: 1, finishReason: 'stop', toolCalls: [],
      usage: { promptTokens: 20, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 30 } };
  });
  const result = await runRealAgentTurn({
    session, userContent: 'Inspect workspace', modelClient, kernel: server.kernel, store: server.store,
    bootstrap: server.bootstrap, hooks: server.runtimeHooks, approvalBroker: server.approvalBroker,
    signal: AbortSignal.timeout(15000), emit() {},
  });
  expect(result.run?.status).toBe('completed');
  const tools = requests[0].tools!;
  expect(tools.map(t => t.name)).toContain('tool_search');
  expect(tools.some(t => ['slow_work', 'v1', 'change', 'mcp_read_fixture', 'mcp_prompt_fixture'].includes(t.name))).toBe(false);
  expect(tools.length).toBeLessThanOrEqual(12);
  const schemas = tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }));
  expect(estimateTextTokens(JSON.stringify(schemas))).toBeLessThanOrEqual(2000);
});
