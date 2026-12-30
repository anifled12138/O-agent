import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { getRequestListener } from '@hono/node-server';
import { MockModelClient } from '@harness/provider';
import { DEFAULT_RUN_BUDGET } from '@harness/protocol';
import { endpoint, rpcFrames, taskState } from '@harness/a2a';
import { HarnessServerApp } from '../../../apps/server/src/app.js';
import type { Task } from '../../../apps/server/src/store-a2a.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  vi.unstubAllEnvs();
});

async function listen(http: Server) {
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  return 'http://127.0.0.1:' + (http.address() as { port: number }).port;
}

async function instance(dataDir?: string) {
  if (!dataDir) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'track6-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    dataDir = dir;
  }
  const app = new HarnessServerApp({ dataDir, masterSecret: 'integration-master', authToken: 'test-bearer',
    runtimeId: 'track6', runtimeKind: 'cloud', runtimeName: 'track6' });
  await app.init();
  let closed = false;
  const close = async () => { if (!closed) await app.shutdown(); closed = true; };
  cleanup.push(close);
  const base = await listen(createServer(getRequestListener(app.app.fetch)));
  const request = (url: string, body?: unknown, token = 'test-bearer') => fetch(base + url, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  });
  const json = async (url: string, body?: unknown) => {
    const res = await request(url, body);
    expect(res.status, url).toBe(200);
    return await res.json() as {
      task: Task; peer: { id: string; card: { url: string; capabilities: { streaming: boolean } } };
      server: { id: string }; error: { code: number }; authorizationUrl: string;
      resources: unknown[]; prompts: { serverId: string }[]; contents: { text: string }[];
      messages: { content: { text: string } }[];
      result: { id: string; status: { state: string }; capabilities: { tools: object }; tools: { name: string }[]; content: { text: string }[] };
    };
  };
  const rpc = (method: string, params: unknown) => json('/api/v2/a2a/rpc', { jsonrpc: '2.0', id: 1, method, params });
  // Only replace inference. All run state, policy, transport, kernel and persistence are real.
  vi.spyOn(app as unknown as { resolveModelClient(): MockModelClient }, 'resolveModelClient').mockImplementation(() =>
    new MockModelClient((req, index) => {
      const prompt = req.messages.find(m => m.role === 'user')?.content;
      if (prompt === 'fail') throw new Error('private failure detail');
      const ask = prompt === 'ask' && index === 0;
      return { content: ask ? '' : 'verified response', toolCalls: ask
        ? [{ id: 'q', name: 'ask_user', arguments: { question: 'Which option?' } }] : [],
        usage: { promptTokens: 50, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 60 },
        finishReason: ask ? 'tool_calls' : prompt === 'limit' ? 'length' : 'stop', model: 'mock', latencyMs: 1 };
    }));
  return { app, base, dataDir, request, json, rpc, close };
}

it('discovers and mounts a peer, streams real runs, persists credentials and aligns cancellation and failure', async () => {
  const a = await instance();
  const b = await instance();
  vi.stubEnv('O_AGENT_PUBLIC_URL', '');
  const peers = '/api/v2/a2a/peers';
  const tasks = '/api/v2/a2a/tasks';
  const registration = { agentCardUrl: b.base + '/.well-known/agent-card.json', authToken: 'test-bearer' };
  expect((await b.request('/api/v2/a2a/rpc', {}, 'wrong')).status).toBe(401);
  expect((await a.request(peers, registration)).status).toBe(400);
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', b.base);
  const { peer } = await a.json(peers, registration);
  expect(peer.card.capabilities.streaming).toBe(true);
  expect(peer.card.url).toBe(b.base + '/api/v2/a2a/rpc');
  expect(JSON.stringify(a.app.store.a2a.listPeers())).not.toContain('test-bearer');
  expect(JSON.stringify(peer)).not.toContain('encryptedToken');
  const stream = await a.request(tasks, { peerId: peer.id, prompt: 'test', stream: true });
  const events: Task[] = [];
  for await (const event of rpcFrames<Task>(stream)) events.push(event);
  expect(events.map(e => e.state)).toEqual(['submitted', 'working', 'working', 'completed']);
  expect(events.at(-2)?.outputSummary).toBe('verified response');
  const remote = b.app.store.a2a.task(events.at(-1)!.remoteId!)!;
  const run = b.app.store.runtime.getRun(remote.runId!)!;
  expect(run.status).toBe('completed');
  expect(run.budget.maxSteps).toBe(DEFAULT_RUN_BUDGET.maxSteps);
  expect(run.finalMessageId).toBeTruthy();
  expect(b.app.store.getSession(remote.sessionId!)?.permissionProfile).toBe('workspace_auto');
  expect((await b.rpc('tasks/cancel', { id: remote.id })).error.code).toBe(-32002);
  const failed = await a.json(tasks, { peerId: peer.id, prompt: 'fail' });
  expect(failed.task.state).toBe('failed');
  expect(JSON.stringify(failed)).not.toContain('private failure detail');
  const limited = await a.json(tasks, { peerId: peer.id, prompt: 'limit' });
  expect(limited.task.state).toBe('failed');
  expect(limited.task.error).toMatch(/interrupted|budget_exhausted/);
  const waiting = await a.json(tasks, { peerId: peer.id, prompt: 'ask' });
  expect(waiting.task.state).toBe('input-required');
  expect((await a.json(tasks + '/' + waiting.task.id + '/cancel', {})).task.state).toBe('canceled');
  const canceled = b.app.store.a2a.task(waiting.task.remoteId!)!;
  expect(b.app.store.runtime.getRun(canceled.runId!)?.status).toBe('cancelled');
  await a.close();
  const reopened = await instance(a.dataDir);
  const lease = reopened.app.kernel.acquireLease();
  try {
    const result = await lease.invoke('a2a_' + peer.id, { prompt: 'again' },
      { taskId: 'a', nodeId: 'b', runtimeId: 't', toolCallId: 'c', workspaceDir: a.dataDir });
    expect(result.output.text).toBe('verified response');
  } finally { await lease.release(); }
  expect(reopened.app.store.a2a.task(events[0].id)?.state).toBe('completed');
  await reopened.json(peers + '/' + peer.id + '/toggle', { enabled: false });
  expect(reopened.app.kernel.listActiveCapabilities().some(t => t.name === 'a2a_' + peer.id)).toBe(false);
});

it('blocks private targets, off-origin cards, redirects and unauthorized calls', async () => {
  for (const url of ['http://public.example', 'https://user:pass@example.com', 'https://127.1', 'https://[::ffff:7f00:1]',
    'https://[::1]', 'https://169.254.169.254', 'file:///tmp/secret', 'https://10.0.0.1/', 'https://example.com?token=x'])
    expect(() => endpoint(url)).toThrow();
  expect(taskState('needs_reconciliation')).toBe('failed');
  const a = await instance();
  const host = await listen(createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: a.base });
    res.end(JSON.stringify({ name: 'evil', version: '1', description: '', url: 'https://example.org/rpc',
      skills: [], capabilities: {}, defaultInputModes: [], defaultOutputModes: [] }));
  }));
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', host);
  for (const path of ['/redirect', '/card'])
    expect((await a.request('/api/v2/a2a/peers', { agentCardUrl: host + path })).status).toBe(400);
  expect(a.app.store.a2a.listPeers()).toEqual([]);
  expect((await a.request('/api/v2/mcp/servers', { transport: 'http', name: 'bad', url: a.base })).status).toBe(400);
});

it('exposes only opted-in, authenticated MCP tasks and pure workshop tools', async () => {
  const a = await instance();
  const rpc = (method: string, params = {}) => a.json('/mcp', { jsonrpc: '2.0', id: 1, method, params });
  expect((await a.request('/mcp', {})).status).toBe(404);
  await a.json('/api/v2/mcp/exposure', { enabled: true });
  expect((await a.request('/mcp', {}, 'bad')).status).toBe(401);
  expect((await rpc('initialize')).result.capabilities.tools).toEqual({});
  await a.app.toolManager.createTool({ name: 'double', description: 'Double', sampleInput: { x: 1 },
    sourceCode: 'input=>({y:input.x*2})' });
  const tools = (await rpc('tools/list')).result.tools.map((t: { name: string }) => t.name);
  expect(tools).toEqual(['task_submit', 'task_get', 'task_cancel', 'workshop_double']);
  const call = async (name: string, args: object) => JSON.parse((await rpc('tools/call', { name, arguments: args })).result.content[0].text);
  expect(await call('workshop_double', { x: 3 })).toEqual({ y: 6 });
  const { id } = await call('task_submit', { prompt: 'test' });
  await vi.waitFor(async () => expect((await call('task_get', { id })).state).toBe('completed'));
  await a.json('/api/v2/mcp/exposure', { enabled: false });
  expect((await a.request('/mcp', {})).status).toBe(404);
});

it('negotiates resources and prompts, rolls back failed replacements and rotates OAuth tokens via PKCE', async () => {
  const a = await instance();
  const received: string[] = [];
  let challenge = '';
  const host = await listen(createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/metadata') {
      res.end(JSON.stringify({ resource: host + '/rpc', authorization_servers: [host] }));
      return;
    }
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.end(JSON.stringify({ issuer: host, authorization_endpoint: host + '/authorize',
        token_endpoint: host + '/token', code_challenge_methods_supported: ['S256'] }));
      return;
    }
    if (req.url === '/token') {
      const form = new URLSearchParams(raw);
      const refresh = form.get('grant_type') === 'refresh_token';
      if (form.get('resource') !== host + '/rpc' || (refresh ? form.get('refresh_token') !== 'rotating-secret'
        : form.get('code') !== 'example' || createHash('sha256').update(form.get('code_verifier')!).digest('base64url') !== challenge)) {
        res.writeHead(403).end();
        return;
      }
      received.push(form.get('grant_type')!);
      res.end(JSON.stringify({ token_type: 'Bearer', access_token: refresh ? 'refreshed-secret' : 'initial-secret',
        expires_in: refresh ? 3600 : 1, refresh_token: 'rotating-secret' }));
      return;
    }
    if (!['Bearer manual-secret', 'Bearer refreshed-secret'].includes(req.headers.authorization ?? '')) {
      res.setHeader('WWW-Authenticate', 'Bearer resource_metadata="' + host + '/metadata"');
      res.writeHead(401).end();
      return;
    }
    const { id, method, params } = JSON.parse(raw);
    received.push(method);
    if (method === 'initialize') res.setHeader('Mcp-Session-Id', 'session');
    else if (req.headers['mcp-session-id'] !== 'session' || req.headers['mcp-protocol-version'] !== '2025-11-25') {
      res.writeHead(400).end();
      return;
    }
    if (method === 'notifications/initialized') { res.writeHead(202).end(); return; }
    const data: Record<string, unknown> = {
      initialize: { protocolVersion: '2025-11-25', capabilities: { resources: {}, prompts: {} } },
      'resources/list': params.cursor ? { resources: [{ uri: 'demo:2', name: 'Two' }] }
        : { resources: [{ uri: 'demo:1', name: 'One' }], nextCursor: 'more' },
      'resources/read': { contents: [{ uri: params.uri, text: 'read ' + params.uri }] },
      'prompts/list': { prompts: [{ name: 'greet', arguments: [{ name: 'who', required: true }] }] },
      'prompts/get': { messages: [{ role: 'user', content: { type: 'text', text: 'Hello ' + params.arguments?.who } }] },
    };
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: data[method] }));
  }));
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', host);
  vi.stubEnv('O_AGENT_PUBLIC_URL', a.base);
  const servers = '/api/v2/mcp/servers';
  const input = { name: 'external', transport: 'http', url: host + '/rpc', bearerToken: 'manual-secret' };
  const { server } = await a.json(servers, input);
  const url = servers + '/' + server.id;
  expect(received).toEqual(['initialize', 'notifications/initialized', 'resources/list', 'resources/list', 'prompts/list']);
  expect((await a.json(url + '/resources')).resources).toHaveLength(2);
  expect((await a.json(url + '/prompts')).prompts[0].serverId).toBe(server.id);
  expect((await a.request(url + '/resources/read', { uri: 'file:///not-advertised' })).status).toBe(400);
  expect((await a.request(url + '/prompts/get', { name: 'greet' })).status).toBe(400);
  expect((await a.request(servers, { ...input, id: server.id, bearerToken: 'rejected' })).status).toBe(400);
  expect((await a.json(url + '/resources/read', { uri: 'demo:2' })).contents[0].text).toBe('read demo:2');
  expect((await a.json(url + '/prompts/get', { name: 'greet', arguments: { who: 'Ada' } })).messages[0].content.text).toBe('Hello Ada');
  const lease = a.app.kernel.acquireLease();
  try {
    const exec = { taskId: 'mcp', nodeId: 'server', runtimeId: 'test', toolCallId: 'call', workspaceDir: a.dataDir };
    const read = await lease.invoke('mcp_read_' + server.id, { uri: 'demo:2' }, exec);
    expect(read.output.contents).toEqual([{ uri: 'demo:2', text: 'read demo:2' }]);
    const render = await lease.invoke('mcp_prompt_' + server.id, { name: 'greet', arguments: { who: 'Bob' } }, exec);
    expect(JSON.stringify(render.output)).toContain('Hello Bob');
  } finally { await lease.release(); }
  const auth = await a.json(url + '/oauth/start', { clientId: 'agent' });
  const params = new URL(auth.authorizationUrl).searchParams;
  challenge = params.get('code_challenge')!;
  expect(params.get('code_challenge_method')).toBe('S256');
  const callback = '/oauth/mcp/callback?code=example&state=';
  expect((await a.request(callback + 'wrong')).status).toBe(400);
  expect((await a.request(callback + params.get('state'))).status).toBe(200);
  expect((await a.request(callback + params.get('state'))).status).toBe(400);
  expect(received).toContain('authorization_code');
  expect(received).toContain('refresh_token');
  expect(JSON.stringify(a.app.store.getSetting('mcp_servers_config', []))).not.toMatch(/manual-secret|refreshed-secret|rotating-secret/);
  await a.close();
  const reopened = await instance(a.dataDir);
  expect((await reopened.json(url + '/resources/read', { uri: 'demo:1' })).contents[0].text).toBe('read demo:1');
});

it('keeps a detached turn, resumes a question and replays its final artifact without repeating work', async () => {
  const server = await instance();
  const message = { role: 'user', kind: 'message', messageId: 'same-message', parts: [{ kind: 'text', text: 'ask' }] };
  const started = await server.request('/api/v2/a2a/rpc', {
    jsonrpc: '2.0', id: 'initial', method: 'message/stream', params: { message },
  });
  let id = '';
  for await (const event of rpcFrames<{ result: { id: string } }>(started)) {
    id = event.result.id;
    break;
  }
  expect(id).toBeTruthy();
  const retry = await server.rpc('message/send', { message, configuration: { blocking: true } });
  expect(retry.result.id).toBe(id);
  expect(retry.result.status.state).toBe('input-required');
  const done = await server.rpc('message/send', { message: { ...message, taskId: id, messageId: 'answer',
    parts: [{ kind: 'text', text: 'Option A' }] }, configuration: { blocking: true } });
  expect(done.result.status.state).toBe('completed');
  expect(server.app.store.a2a.listTasks()).toHaveLength(1);
  const replay = await server.request('/api/v2/a2a/rpc', {
    jsonrpc: '2.0', id: 2, method: 'tasks/resubscribe', params: { id },
  });
  const frames = await replay.text();
  expect(frames).toContain('"kind":"artifact-update"');
  expect(frames).toContain('verified response');
  expect(frames).toContain('"final":true');
});
