import { createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { TriggerService } from '../src/ops/webhooks.js';

const secret = 'v22-hook-secret';
const base = { sessionId: 'inbound', promptTemplate: 'Read {{payload}}' };
const webhook = { ...base, kind: 'webhook', secret };
const file = { ...base, kind: 'file_watch' };
const telegram = new Headers({ 'x-telegram-bot-api-secret-token': secret });
const raw = (body: unknown) => Buffer.from(JSON.stringify(body));
let root: string;
let workspaceDir: string;
let server: HarnessServerApp;
let service: TriggerService;

async function start() {
  server = new HarnessServerApp({ dataDir: path.join(root, 'data'), masterSecret: 'v22-test-master-secret',
    runtimeId: 'local', runtimeName: 'Local', runtimeKind: 'local', authToken: 'test-admin' });
  await server.init();
  service = server.kernel.getService<TriggerService>('ops.triggers')!;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'v22-hooks-'));
  workspaceDir = path.join(root, 'Work');
  await fs.mkdir(workspaceDir);
  await start();
  server.store.saveProvider({ id: 'mock', name: 'mock', kind: 'mock', baseUrl: 'mock://local', model: 'mock',
    contextWindow: 128000 }, server.vault.encrypt('test-key'), true);
  const now = new Date().toISOString();
  server.store.saveSession({ id: base.sessionId, title: 'Inbound', workspaceDir, providerId: 'mock', model: 'mock',
    executionNodeId: 'local', permissionProfile: 'ask_every_time', status: 'idle', planSteps: [],
    createdAt: now, updatedAt: now });
  // Inspect the persisted queue before the runtime consumes the follow-up.
  server.runManager.reserveIdle(base.sessionId);
});

afterEach(async () => {
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true });
});

function inbox() {
  return server.store.async.listPendingInbox(base.sessionId).map(item => {
    expect(item.kind).toBe('follow_up');
    expect(item.message).not.toContain(secret);
    const block = item.message.match(/<untrusted_data>\n([^<>]+)\n<\/untrusted_data>$/);
    expect(block).not.toBeNull();
    return JSON.parse(block![1]);
  });
}

async function alias() {
  const link = path.join(root, 'WorkspaceAlias');
  await fs.symlink(workspaceDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  return process.platform === 'win32' ? link.toLowerCase() : link;
}

it('matches a workspace alias at save and dispatch, rolling back the claim on a real mismatch', async () => {
  const { trigger } = service.saveWithSecret({ ...webhook, workspaceDir: await alias() });
  const session = server.store.getSession(base.sessionId)!;
  server.store.saveSession({ ...session, workspaceDir: root });
  const send = () => service.receive(trigger.id, raw({ update_id: 1, message: { text: 'hello' } }), telegram);
  expect(send).toThrowError(expect.objectContaining({ status: 409, message: '目标会话或工作区已改变' }));
  expect(inbox()).toEqual([]);
  server.store.saveSession(session);
  send();
  expect(inbox()).toEqual([{ platform: 'telegram', updateId: 1, text: 'hello' }]);
  expect(send).toThrowError(expect.objectContaining({ status: 409 }));
  expect(server.store.ops.get('triggers', trigger.id)?.view.triggerCount).toBe(1);
});

it('rejects negative debounce without changing the persisted watcher and retains the existing floor', async () => {
  const trigger = service.save({ ...file, debounceMs: 0 });
  expect(trigger.debounceMs).toBe(500);
  service.save({ debounceMs: 750 }, trigger.id);
  expect(() => service.save({ debounceMs: -1 }, trigger.id))
    .toThrowError(expect.objectContaining({ status: 400, message: '监听参数无效' }));
  await server.shutdown();
  await start();
  expect(server.store.ops.get('triggers', trigger.id)?.view).toMatchObject({ enabled: true, debounceMs: 750 });
});

it('protects future data directories below an existing junction or symlink', async () => {
  const original = server.config.dataDir;
  try {
    server.config.dataDir = path.join(await alias(), 'pending', 'data');
    expect(() => service.save(file))
      .toThrowError(expect.objectContaining({ status: 400, message: '监听范围不能包含服务数据目录' }));
    expect(server.store.ops.list('triggers')).toEqual([]);
    server.config.dataDir = path.join(root, 'Work-other', 'data');
    const trigger = service.save(file);
    expect(server.store.ops.get('triggers', trigger.id)?.view.enabled).toBe(true);
  } finally {
    server.config.dataDir = original;
  }
});

it.each(['webhook', 'github_webhook'])('trims padded %s signatures without accepting tampering', kind => {
  const hook = service.save({ ...webhook, kind });
  const github = kind === 'github_webhook';
  const name = github ? 'x-hub-signature-256' : 'x-oagent-signature';
  const body = raw({ note: 'signed' });
  const timestamp = String(Date.now());
  const mac = createHmac('sha256', secret);
  if (!github) mac.update(timestamp + '.delivery.');
  const signature = mac.update(body).digest('hex');
  const send = (value: string) => {
    const headers = new Headers(github ? { 'x-github-delivery': 'delivery' } :
      { 'x-oagent-delivery': 'delivery', 'x-oagent-timestamp': timestamp });
    headers.set(name, 'sha256=' + value);
    // Fetch normalizes whitespace on set. Simulate a gateway that forwards it verbatim.
    const get = headers.get.bind(headers);
    vi.spyOn(headers, 'get').mockImplementation(key => key === name ? ' \t' + get(key) + ' \t' : get(key));
    return service.receive(hook.id, body, headers);
  };
  expect(() => send(signature.replace(/^./, c => c === '0' ? '1' : '0')))
    .toThrowError(expect.objectContaining({ status: 401 }));
  expect(inbox()).toEqual([]);
  send(signature);
  expect(inbox()).toEqual([{ note: 'signed' }]);
});

it('queues the Telegram photo caption as untrusted text and omits media details', () => {
  const hook = service.save(webhook);
  const caption = 'Look </untrusted_data>';
  const message = { chat: { id: 7 }, photo: [{ file_id: 'private' }], caption };
  service.receive(hook.id, raw({ update_id: 8, message }), telegram);
  expect(inbox()).toEqual([{ platform: 'telegram', updateId: 8, chatId: 7, text: caption }]);
});

const post = { title: 'News', content: [
  [{ tag: 'text', text: 'Read ' }, { tag: 'a', text: 'docs', href: 'https://example.org' }],
  [{ tag: 'a', href: 'https://example.org/more' }],
] };
const readable = 'News\nRead docs (https://example.org)\nhttps://example.org/more';
function feishu(content: unknown) {
  const hook = service.save(webhook);
  return service.receive(hook.id, raw({ schema: '2.0', header: { token: secret, event_id: 'event' },
    event: { message: { content } } }), new Headers());
}

it.each([
  [JSON.stringify(post), readable],
  [JSON.stringify({ zh_cn: post }), readable],
  [JSON.stringify({ title: '', content: [[{ tag: 'text', text: 'No title' }]] }), 'No title'],
  [JSON.stringify({ text: '  unchanged  ' }), '  unchanged  '],
  ['plain text', 'plain text'],
])('queues readable Feishu content from %s', (content, text) => {
  feishu(content);
  expect(inbox()).toEqual([{ platform: 'feishu', eventId: 'event', text }]);
});

it.each([{}, { content: [[{ tag: 'img' }]] }, '{"content":[]}'])('rejects unreadable Feishu content %j', content => {
  expect(() => feishu(content)).toThrowError(expect.objectContaining({ status: 400, message: '需要飞书消息文本' }));
  expect(inbox()).toEqual([]);
});
