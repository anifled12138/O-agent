import { once } from 'node:events';
import type { Microkernel } from '@harness/kernel';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { CloudLinkClient, httpUrlToNodeWsUrl, normalizeCloudHttpUrl } from '../src/cloud-link.js';

it.each([
  ['https://host/ws/node/', 'https://host', 'wss://host/ws/node'],
  ['wss://host/ws/node', 'https://host', 'wss://host/ws/node'],
  ['http://127.0.0.1:8787/ws/node', 'http://127.0.0.1:8787', 'ws://127.0.0.1:8787/ws/node'],
  ['http://127.0.0.1:8787/ws/node/', 'http://127.0.0.1:8787', 'ws://127.0.0.1:8787/ws/node'],
  ['https://host/subpath/', 'https://host/subpath', 'wss://host/subpath/ws/node'],
  [' ws://host/Base/WS/Node/// ', 'http://host/Base', 'ws://host/Base/ws/node'],
  ['1.2.3.4:8787', 'http://1.2.3.4:8787', 'ws://1.2.3.4:8787/ws/node'],
  ['host/ws/node/', 'http://host', 'ws://host/ws/node'],
  ['https://ws/node', 'https://ws/node', 'wss://ws/node/ws/node'],
  ['', '', ''],
  ['   ', '', ''],
])('normalizes "%s" for HTTP and WebSocket', (input, http, ws) => {
  expect(normalizeCloudHttpUrl(input)).toBe(http);
  expect(httpUrlToNodeWsUrl(input)).toBe(ws);
  expect(httpUrlToNodeWsUrl(http)).toBe(ws);
});

const token = 'secret-xyz-123';
const accepted = JSON.stringify({ type: 'node.registered', ok: true, cloudNode: { name: 'Cloud' } });
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

async function startRelay(register: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/base/ws/node' });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  const peers: WebSocket[] = [];
  server.on('connection', socket => {
    peers.push(socket);
    socket.once('message', raw => {
      if (JSON.parse(raw.toString()).type === 'node.register') register(socket);
    });
  });
  const client = new CloudLinkClient({
    enabled: true, token, cloudUrl: 'http://127.0.0.1:' + address.port + '/base/ws/node/',
  }, () => ({
    nodeId: 'desktop', name: 'Desktop', kind: 'local', os: process.platform, arch: process.arch,
    status: 'online', workspaceRoot: process.cwd(), activeTaskIds: [], capabilityEpoch: 0,
    lastHeartbeatAt: new Date().toISOString(),
  }), {} as Microkernel, process.cwd(), undefined, { reconnectBaseMs: 10 });
  cleanup.push(async () => {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });
  client.start();
  return { client, peers, server };
}

it.each(['registration', 'policy close'])('redacts %s errors and suspends retries', async mode => {
  const error = 'bad token ' + token + ' ' + token + ' Bearer other-key ?token=query-key&x=1';
  const { client, peers, server } = await startRelay(socket => {
    if (mode === 'policy close') socket.close(1008, error);
    else socket.send(JSON.stringify({ type: 'node.registered', ok: false, error }));
  });
  await vi.waitFor(() => {
    expect(client.getStatus().state).toBe('error');
    expect(server.clients.size).toBe(0);
  });
  const status = client.getStatus();
  expect(status.lastError).toContain('bad token [redacted] [redacted] Bearer [redacted] ?token=[redacted]&x=1');
  expect(JSON.stringify(status)).not.toContain(token);
  expect(status.reconnectCount).toBe(0);
  expect(client['reconnectTimer']).toBeNull();
  expect(peers).toHaveLength(1);
});

it('redacts socket errors before storage and ignores errors after stop', async () => {
  const { client } = await startRelay(socket => socket.send(accepted));
  await vi.waitFor(() => expect(client.getStatus().state).toBe('connected'));
  const socket = client['connection']!.socket;
  socket.emit('error', new Error('failed ' + token));
  expect(client['lastError']).toBe('failed [redacted]');
  client.stop();
  socket.emit('error', new Error('late ' + token));
  expect(client.getStatus()).toMatchObject({ state: 'disconnected', lastError: 'failed [redacted]' });
});

it('redacts credentials in a malformed URL and its connection error', async () => {
  const { client } = await startRelay(socket => socket.send(accepted));
  client.updateConfig({ enabled: true, token, cloudUrl: 'http://[invalid/?token=' + token });
  const status = client.getStatus();
  expect(status.state).toBe('error');
  expect(status.cloudUrl).toContain('token=[redacted]');
  expect(JSON.stringify(status)).not.toContain(token);
});

it('unrefs the heartbeat and stays stopped after the close handshake', async () => {
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  const { client, peers } = await startRelay(socket => socket.send(accepted));
  await vi.waitFor(() => expect(client.getStatus()).toMatchObject({ state: 'connected', cloudNodeName: 'Cloud' }));
  const heartbeat = intervals.mock.results.at(-1)?.value as NodeJS.Timeout;
  expect(heartbeat.hasRef()).toBe(false);
  const closed = once(client['connection']!.socket, 'close');
  client.stop();
  await closed;
  expect(clear).toHaveBeenCalledWith(heartbeat);
  expect(client.getStatus()).toMatchObject({ state: 'disconnected', reconnectCount: 0 });
  expect(client['reconnectTimer']).toBeNull();
  expect(peers).toHaveLength(1);
});

it('re-registers after transient loss and resets backoff', async () => {
  const { client, peers } = await startRelay(socket => socket.send(accepted));
  await vi.waitFor(() => expect(client.getStatus().state).toBe('connected'));
  peers[0].terminate();
  await vi.waitFor(() => expect(client.getStatus()).toMatchObject({ state: 'connected', reconnectCount: 1 }));
  expect(peers).toHaveLength(2);
  expect(client['retryAttempt']).toBe(0);
});

it('unrefs and cancels a pending reconnect on stop', async () => {
  const { client, peers } = await startRelay(socket => socket.send(accepted));
  await vi.waitFor(() => expect(client.getStatus().state).toBe('connected'));
  const closed = once(client['connection']!.socket, 'close');
  peers[0].terminate();
  await closed;
  const timer = client['reconnectTimer']!;
  expect(timer.hasRef()).toBe(false);
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  client.stop();
  expect(clear).toHaveBeenCalledWith(timer);
  expect(client['reconnectTimer']).toBeNull();
});
