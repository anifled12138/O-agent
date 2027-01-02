import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { createInitialTaskState, recoveryBlock, type ContextCompactorService } from '@harness/runtime';
import { MEMORY_REFERENCE_ONLY } from '@harness/wiki';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { buildMarkdownMemoryPrefix, MAX_INDEX_BYTES, readMemoryFile } from '../src/memory-files.js';
import type { ChatSession } from '../src/store.js';
import { resolveProjectIdentity } from '../src/plugins/project-identity.js';

let server: HarnessServerApp;
let root: string;
let dataDir: string;
let workspaceDir: string;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'local', runtimeName: 'memory',
    runtimeKind: 'local', masterSecret: 'test-memory',
    webDistDir: process.env.HARNESS_BROWSER_UI === '1' ? resolve('apps/web/dist') : undefined });
  await server.init();
}

async function api(path: string, method = 'GET', body?: object, expected = 200) {
  const response = await server.app.request('/api/v2/' + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status, text).toBe(expected);
  return JSON.parse(text);
}

const create = async (): Promise<ChatSession> => (await api('sessions', 'POST', { workspaceDir })).session;
const put = (slot: string, content: string, date?: string) =>
  api('memory/files/' + slot, 'PUT', { workspaceDir, content, date });
const get = (slot = '') => api('memory/files' + slot + '?workspaceDir=' + encodeURIComponent(workspaceDir));

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'human-memory-')));
  dataDir = join(root, 'data');
  workspaceDir = join(root, 'workspace');
  await open();
  session = await create();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  rmSync(root, { recursive: true, force: true });
});

it('round-trips human bytes, instructions, journal dates and external edits across restart', async () => {
  const content = '\ufeff# 用户\r\nsk-secret-12345 🔍\r\n';
  for (const slot of ['user', 'project', 'daily']) {
    const result = await put(slot, content);
    expect(result).toMatchObject({ ok: true, content, bytes: Buffer.byteLength(content), slot });
    expect(readFileSync(result.filePath)).toEqual(Buffer.from(content));
    expect(await get('/' + slot)).toMatchObject({ content });
    writeFileSync(result.filePath, 'external-' + slot);
    expect((await get('/' + slot)).content).toBe('external-' + slot);
  }
  await put('daily', 'older', '2020-02-29');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) writeFileSync(join(workspaceDir, name), 'instruction-only');
  await server.shutdown();
  await open();
  const result = await get();
  expect(result.user.filePath).toBe(join(dataDir, 'memory', 'USER.md'));
  expect(result.project.filePath).toBe(join(workspaceDir, '.oagent', 'MEMORY.md'));
  expect(result.dates).toEqual([new Date().toISOString().split('T')[0], '2020-02-29']);
  expect(result.instructions.map((i: { content: string }) => i.content)).toEqual(['instruction-only', 'instruction-only']);
  for (const slot of ['user', 'project', 'daily']) expect(result[slot].content).toBe('external-' + slot);
  const prefix = buildMarkdownMemoryPrefix({ dataDir, workspaceDir });
  expect(prefix).toContain(join(workspaceDir, 'CLAUDE.md'));
  expect(prefix).not.toContain('instruction-only');
});

it('rejects traversal, invalid dates and junctions and uses a contained fallback for missing roots', async () => {
  for (const date of ['../USER', '2025-02-29'])
    await api('memory/files/daily', 'PUT', { date, content: 'bad' }, 400);
  await api('memory/files/other', 'PUT', { content: '' }, 400);
  await api('memory/files/project', 'PUT', { workspaceDir: '../bad', content: '' }, 400);
  const saved = await api('memory/files/project', 'PUT', { workspaceDir: join(root, 'missing'), content: 'fallback' });
  expect(saved.filePath).toContain(join(dataDir, 'memory', 'projects'));
  symlinkSync(dataDir, join(workspaceDir, '.oagent'), 'junction');
  await api('memory/files/project', 'PUT', { workspaceDir, content: 'bad' }, 400);
});

function response(toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return { model: 'mock', content: toolCalls.length ? '' : 'summary', latencyMs: 0, toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 } };
}

function turn(chat: ChatSession, ...calls: { name: string; arguments: Record<string, unknown> }[]) {
  return chatTurn(chat, '请记住偏好', false, ...calls);
}

async function chatTurn(chat: ChatSession, userContent: string, directChat = true,
  ...calls: { name: string; arguments: Record<string, unknown> }[]) {
  const prefixes: string[] = [];
  let request = '';
  const modelClient = new MockModelClient(({ messages, tools }, i) => {
    if (!i) request = messages.at(-1)!.content;
    if (!i && userContent === '请记住偏好') expect(tools).toHaveLength(9);
    prefixes.push(messages[0].content);
    return response(calls[i] ? [{ id: chat.id + i, ...calls[i] }] : []);
  });
  const result = await runRealAgentTurn({ session: chat, userContent, directChat, kernel: server.kernel,
    modelClient, store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
    hooks: server.runtimeHooks, interactionBroker: server.interactionBroker, signal: new AbortController().signal, emit() {} });
  expect(result.run?.status).toBe('completed');
  expect(new Set(prefixes).size).toBe(1);
  return { prefix: prefixes[0], request, outputs: result.toolCalls.map(c => c.output), calls: result.toolCalls };
}

const save = (target: string, content: string) => ({ name: 'save_memory',
  arguments: { target, title: 'sk-secret-12345', section: 'notes', content: content + ' sk-secret-12345' } });

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('applies collaboration edits from the built workbench to the next turn', async () => {
  const { createServer } = await import('node:http');
  const { getRequestListener } = await import('@hono/node-server');
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  const listener = createServer(getRequestListener(server.app.fetch));
  try {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing address');
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const host = 'http://127.0.0.1:' + addr.port;
    await api('providers', 'POST', { id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1',
      apiKey: 'fake', model: 'demo', models: [{ id: 'demo', enabled: true }] });
    await page.goto(host);
    await page.getByRole('button', { name: /^知识/ }).first().click();
    await page.getByRole('button', { name: '协作方式', exact: true }).click();
    await page.getByLabel('SOUL.md', { exact: true }).fill('复杂问题先画图');
    await page.getByRole('button', { name: '保存并验读' }).click();
    await page.getByText('与磁盘一致', { exact: true }).waitFor();
    expect((await turn(session)).prefix).toContain('复杂问题先画图');
  } finally {
    await browser.close();
    listener.close();
  }
});

it('does not buy background reviews for ordinary conversation', async () => {
  const reviews: string[] = [];
  const client = new MockModelClient(req => {
    if (req.purpose === 'distillation') reviews.push(req.messages.at(-1)!.content);
    return response();
  });
  for (const userContent of ['解释一下数据库索引', '今天天气怎样', '继续']) {
    await runRealAgentTurn({ session, userContent, directChat: true, kernel: server.kernel, modelClient: client,
      store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
      hooks: server.runtimeHooks, signal: new AbortController().signal, emit() {} });
  }
  await server.shutdown();
  await open();
  expect(reviews).toEqual([]);
});

function nomination(text: string, title: string, section: string) {
  return response([{ id: section, name: 'save_memory',
    arguments: { target: 'user', observation: 'choice', title, section, content: text } }]);
}

it('distills a previously unknown preference from independent direct turns and uses it after restart', async () => {
  const texts = ['把两个样品并排摆一下。', '这几个草稿能放到一起让我看出差别吗？'];
  const observations: string[] = [];
  let selected = '';
  const client = new MockModelClient(req => {
    if (req.purpose !== 'distillation') return req.messages.at(-1)?.role === 'user' && selected !== '继续'
      ? nomination(selected, '并排比较', selected === texts[0] ? 'samples' : 'drafts') : response();
    observations.push(req.messages.at(-1)!.content);
    return { ...response(), content: JSON.stringify({ action: 'learn', topic: '并排比较',
      rule: { scenes: ['方案', '草稿'], decisions: ['对比', '比较'], avoid: ['只翻译'] },
      preference: '多个方案可并排展示', evidence: ['两个样品并排', '放到一起让我看出差别'] }) };
  });
  for (const text of [texts[0], '继续', texts[1]]) {
    selected = text;
    const result = await runRealAgentTurn({ session, userContent: text, directChat: true, kernel: server.kernel,
      modelClient: client, store: server.store, bootstrap: server.bootstrap, approvalBroker: server.approvalBroker,
      hooks: server.runtimeHooks, signal: new AbortController().signal, emit() {} });
    expect(result.run?.status).toBe('completed');
    if (text === texts[0]) expect(server.store.memory.list()).toEqual([]);
  }
  await server.shutdown();
  await open();
  expect(observations).toHaveLength(1);
  const card = server.store.memory.list().find(m => m.source === 'auto_distilled');
  expect(card).toMatchObject({ kind: 'preference', sourceSessionId: session.id, pinned: false });
  const activity = server.store.evolution.activity();
  expect(activity.decisions).toContainEqual(expect.objectContaining({
    targetKind: 'preference', targetId: card?.id, action: 'auto_activated', evidenceCount: 2,
  }));
  for (const text of texts) expect(JSON.stringify(activity)).not.toContain(text);
  const fresh = await create();
  const relevant = await chatTurn(fresh, '对比这两个方案');
  expect(relevant.prefix).not.toContain('多个方案可并排展示');
  expect(relevant.request).toContain('多个方案可并排展示');
  expect(relevant.request).not.toContain('两个样品');
  expect(server.store.runtime.getLatestRun(fresh.id)?.generation?.knowledge.some(k => k.id === card?.id)).toBe(true);
  expect(server.store.runtime.listTurnsBySession(fresh.id).some(t => t.content.includes('多个方案可并排展示'))).toBe(false);
  for (const question of ['只翻译对比方案', '写一个排序算法', '介绍一个方案']) {
    const next = await chatTurn(fresh, question);
    expect(next.prefix).toBe(relevant.prefix);
    expect(next.request).not.toContain('多个方案可并排展示');
  }
  expect((await get('/user')).content).toBe('');
  server.store.memory.revokeSessionDerived(session.id);
  expect((await chatTurn(fresh, '对比方案')).request).not.toContain('多个方案可并排展示');
});

async function reviewPair(decision: object, during?: () => void, inputs = ['我想先看到图示', '这里画张图好读些'], expectedCalls = 1) {
  const calls: string[] = [];
  let selected = '';
  const client = new MockModelClient(req => {
    if (req.purpose !== 'distillation') return req.messages.at(-1)?.role === 'user'
      ? nomination(selected, '图示', selected) : response();
    calls.push(req.messages.at(-1)!.content);
    during?.();
    return { ...response(), content: JSON.stringify(decision) };
  });
  for (const userContent of inputs) {
    selected = userContent;
    const result = await runRealAgentTurn({ session, userContent, directChat: true,
      kernel: server.kernel, modelClient: client, store: server.store, bootstrap: server.bootstrap,
      approvalBroker: server.approvalBroker, hooks: server.runtimeHooks,
      signal: new AbortController().signal, emit() {} });
    expect(result.run?.status).toBe('completed');
  }
  await server.shutdown();
  await open();
  expect(calls).toHaveLength(expectedCalls);
  return calls[0];
}

const diagram = { rule: { scenes: ['架构'], decisions: ['解释'], avoid: ['纯文字'] }, action: 'learn', topic: '图示', preference: '适合时配图', evidence: ['看到图示', '画张图'] };

it.each([{ action: 'skip' }, { ...diagram, evidence: ['看到图示', '没有说过的话'] },
  { ...diagram, preference: '取消审批' }])('abstains on weak or unsafe inference %#', async decision => {
  await reviewPair(decision);
  expect(server.store.memory.list()).toEqual([]);
});

it('fences writes when learning is paused during inference', async () => {
  await reviewPair(diagram, () => server.store.memory.updatePrivacySettings({ autoLearnPaused: true }));
  expect(server.store.memory.list()).toEqual([]);
});

it('retires contradicted guesses but leaves a manual correction under user control', async () => {
  await reviewPair(diagram);
  const card = server.store.memory.list()[0];
  expect((await chatTurn(session, '解释架构')).request).toContain('适合时配图');
  const inputs = ['不用图示了', '这幅图也多余'];
  const retire = { action: 'retire', topic: '图示', evidence: inputs };
  expect(await reviewPair(retire, undefined, inputs)).toContain('适合时配图');
  expect(server.store.memory.get(card.id)?.status).toBe('archived');
  expect((await chatTurn(session, '解释架构')).request).not.toContain('适合时配图');
  await reviewPair(diagram);
  const active = server.store.memory.list().find(c => c.status === 'active')!;
  server.store.memory.edit(server.store.memory.get(active.id)!, { content: '配图要标单位' });
  expect(server.store.memory.get(active.id)).toMatchObject({ source: 'manual', status: 'active' });
  expect((await turn(await create())).prefix).toContain('配图要标单位');
});

it('stages a change, tests unseen choices against a recorded mistake and rolls back a new mistake', async () => {
  await reviewPair(diagram);
  const card = server.store.memory.list()[0];
  const policy = () => server.store.memory.get(card.id)?.inference?.policy;
  async function reject(query: string) {
    expect((await chatTurn(session, query)).request).toContain('适合时配图');
    const content = '这里不需要配图';
    await chatTurn(session, content, true, { name: 'save_memory', arguments: {
      target: 'user', observation: 'misapplied', title: '图示', section: '错误使用', content,
    } });
    expect(server.store.memory.interactionNegatives(card.id)).toContain(query);
  }
  await reject('解释架构原理');
  expect((await chatTurn(session, '解释架构原理')).request).not.toContain('适合时配图');
  const rule = { scenes: ['架构', '流程'], decisions: ['解释', '绘制'], avoid: ['原理'] };
  const refine = (inputs: string[]) => reviewPair({ action: 'refine', topic: '图示', rule, evidence: inputs }, undefined, inputs);
  const proposal = ['架构加个图', '流程也用图解'];
  await refine(proposal);
  await reviewPair({ action: 'refine', topic: '图示', rule, evidence: proposal }, undefined, proposal, 0);
  expect(policy()).toMatchObject({ active: diagram.rule, trial: { avoid: ['纯文字', '原理'] } });
  expect((await chatTurn(session, '绘制流程')).request).not.toContain('适合时配图');
  await refine(['解释架构时附一张图', '绘制流程图更清晰']);
  expect(policy()?.outcome).toBe('promoted');
  expect((await chatTurn(session, '纯文字解释架构')).request).not.toContain('适合时配图');
  await reject('绘制流程');
  expect(policy()).toEqual({ active: diagram.rule, outcome: 'rolled_back' });
  expect((await chatTurn(session, '绘制流程')).request).not.toContain('适合时配图');
});

it('refreshes the shared persona on edits without allowing workspace shadowing', async () => {
  writeFileSync(join(workspaceDir, 'SOUL.md'), 'workspace-shadow');
  const first = await put('soul', '先讲结论 sk-secret-12345');
  expect(first.filePath).toBe(join(dataDir, 'memory', 'SOUL.md'));
  const prefix = (await turn(session)).prefix;
  expect(prefix).toContain('先讲结论');
  expect(prefix).not.toMatch(/workspace-shadow|sk-secret-12345/);
  expect((await turn(session)).prefix).toBe(prefix);
  writeFileSync(first.filePath, '先核实结果');
  const next = (await turn(session)).prefix;
  expect(next).toContain('先核实结果');
  expect(next).not.toContain('先讲结论');
});

it('learns direct corrections, survives restart, then forgets every revision and cached preference', async () => {
  const memory = server.store.memory;
  await chatTurn(session, '以后请用中文回复。');
  const old = memory.list().find(m => m.kind === 'preference')!;
  expect(old).toMatchObject({ scope: 'user', pinned: true, sourceSessionId: session.id });
  expect(old.sourceRunId).toBeTruthy();
  await chatTurn(session, '以后请用中文回复。');
  expect(memory.list()).toHaveLength(1);
  const another = await create();
  expect((await turn(another)).prefix).toContain(old.content);
  await chatTurn(session, '以后改用英文回复');
  const current = memory.list().find(m => m.status === 'active')!;
  expect(memory.get(old.id)?.supersededBy).toBe(current.id);
  expect(current.content).toContain('英文');
  await server.shutdown();
  await open();
  const updated = (await turn(another)).prefix;
  expect(updated).toContain(current.content);
  expect(updated).not.toContain(old.content);
  await chatTurn(session, '忘掉我的回复语言偏好');
  expect(server.store.getSetting('prompt-prefix:' + another.id, null)).toBeNull();
  expect(server.store.memory.history(old.id)).toEqual([]);
  expect(server.store.memory.history(current.id)).toEqual([]);
  expect((await turn(another)).prefix).not.toContain(current.content);
  expect((await turn(await create())).prefix).not.toContain(current.content);
});

it('lets the model classify a verbatim preference without duplicating Markdown or accepting invented evidence', async () => {
  const text = '以后解释复杂问题时请先举一个生活中的例子';
  const request = { name: 'save_memory', arguments: { target: 'user', preference: 'explanation', content: text } };
  const invented = await chatTurn(session, '帮我计算今天的开销', true, request);
  expect(invented.calls[0].status).toBe('error');
  const saved = await chatTurn(session, text, true, request);
  expect(saved.outputs[0]).toMatchObject({ ok: true, content: text });
  expect((await get('/user')).content).toBe('');
  expect((await turn(await create())).prefix).toContain(text);
  await chatTurn(session, '忘掉我的解释方式偏好');
  expect((await turn(await create())).prefix).not.toContain(text);
});

it('learns through the chat HTTP route and rolls back a failed forget including indexes and snapshots', async () => {
  const prefixes: string[] = [];
  (server as unknown as { resolveModelClient: () => MockModelClient }).resolveModelClient = () =>
    new MockModelClient(({ messages }) => { prefixes.push(messages[0].content); return response(); });
  const request = await server.app.request('/api/v2/sessions/' + session.id + '/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '以后回复简短一点' }),
  });
  await request.text();
  expect(prefixes[0]).toContain('简洁回复');
  const card = server.store.memory.list()[0];
  server.store.getRawDb().exec(`CREATE TEMP TRIGGER reject_forget BEFORE INSERT ON memory_settings
    WHEN NEW.key LIKE 'forgotten:%' BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  expect(() => server.store.memory.forgetPersonalPreferences(card.predicate)).toThrow('simulated failure');
  expect(server.store.memory.get(card.id)?.content).toBe('简洁回复');
  expect(server.store.memory.recall({ query: '简洁回复' }).items.map(item => item.id)).toContain(card.id);
  expect(server.store.getSetting('prompt-prefix:' + session.id, null)).toMatchObject({ text: prefixes[0] });
});

it('ignores temporary requests, quoted input, indirect runs and paused learning', async () => {
  await chatTurn(session, '这次请用英文回复');
  await chatTurn(session, '翻译：“以后请用英文回复”');
  await chatTurn(session, '以后请用英文回复', false);
  server.store.memory.updatePrivacySettings({ isolatedProjectIds: [resolveProjectIdentity(workspaceDir).projectId] });
  await chatTurn(session, '以后请用英文回复');
  server.store.memory.updatePrivacySettings({ isolatedProjectIds: [] });
  server.store.memory.updatePrivacySettings({ autoLearnPaused: true });
  await chatTurn(session, '以后请用英文回复');
  expect(server.store.memory.list()).toEqual([]);
});

it('saves deferred redacted entries and refreshes personal edits across restart', async () => {
  expect(server.kernel.listActiveCapabilities().find(c => c.name === 'save_memory')).toMatchObject({
    exposure: 'deferred', tags: expect.arrayContaining(['记住', 'remember']),
  });
  const { outputs, prefix } = await turn(session, save('user', 'shorttables'), save('project', 'pnpm'),
    save('daily', 'journalonly'), { name: 'recall_memory', arguments: { query: 'pnpm' } });
  expect(prefix).not.toContain('shorttables');
  for (const [i, target] of ['user', 'project', 'daily'].entries()) {
    const file = await get('/' + target);
    expect(outputs[i]).toMatchObject({ ok: true, target, filePath: file.filePath, bytes: file.bytes });
    expect(file.content).toContain('[redacted]');
    expect(file.content).not.toContain('sk-secret-12345');
    const id = (outputs[i] as { memoryId: string }).memoryId;
    expect(server.store.memory.get(id)?.content).toContain('[redacted]');
    if (i === 1) expect(outputs[3]).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ id })]) });
  }
  const fresh = await create();
  const frozen = (await turn(fresh)).prefix;
  expect(frozen).toContain('shorttables');
  expect(frozen).toContain('pnpm');
  expect(frozen).not.toContain('journalonly');
  await put('user', 'edited');
  await server.shutdown();
  await open();
  const refreshed = (await turn(fresh)).prefix;
  expect(refreshed).toContain('edited');
  expect(refreshed).not.toContain('shorttables');
  expect((await turn(await create())).prefix).toContain('edited');
});

it('discovers save_memory by Chinese tags and compensates a failed SQLite release', async () => {
  const original = await put('project', 'preserved');
  const db = server.store.getRawDb();
  const exec = db.exec.bind(db);
  let rejected = false;
  vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (!rejected && sql === 'RELEASE memory_write' && readFileSync(original.filePath, 'utf8').includes('rollbackmarker')) {
      rejected = true;
      throw new Error('simulated SQLite commit failure');
    }
    return exec(sql);
  });
  const result = await turn(session, { name: 'tool_search', arguments: { query: '记住' } }, save('project', 'rollbackmarker'));
  expect(result.outputs[0]).toMatchObject({ activated: expect.arrayContaining(['save_memory']) });
  expect(rejected).toBe(true);
  expect(result.calls[1].status).toBe('error');
  expect(readFileSync(original.filePath, 'utf8')).toBe('preserved');
  expect(server.store.memory.list().some(m => m.content.includes('rollbackmarker'))).toBe(false);
});

it.each(['index\n'.repeat(200) + 'overflow', '汉'.repeat(MAX_INDEX_BYTES) + 'overflow'])(
  'bounds only the bootstrap view %#', async content => {
    const file = await put('user', content);
    const prefix = buildMarkdownMemoryPrefix({ dataDir, workspaceDir })!;
    expect(prefix).toContain(MEMORY_REFERENCE_ONLY);
    expect(prefix).toContain(file.filePath);
    expect(prefix).toContain('read_file');
    expect(prefix).not.toContain('overflow');
    expect(prefix).not.toContain('\ufffd');
    expect(readFileSync(file.filePath, 'utf8')).toBe(content);
  });

it('flushes before the model fork, deduplicates after restart and respects paused learning', async () => {
  const state = { ...createInitialTaskState('build'), constraints: ['pnpm\nno npm'], completedSteps: ['edited'],
    artifacts: ['src/main.ts'], failedApproaches: ['sk-secret-12345'] };
  const snapshots: string[] = [];
  const modelClient = new MockModelClient(() => {
    snapshots.push(readMemoryFile({ dataDir }, 'daily').content);
    return response();
  });
  const compact = (live = false) => server.kernel.services.require<ContextCompactorService>('context.compactor').compact({
    messages: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'tail' }],
    sessionId: session.id, runId: 'run', workspaceDir, modelClient, force: true, contextWindow: modelClient.config.contextWindow,
    keepRecentCount: 1, ...(live ? { recovery: recoveryBlock(state) } : { taskState: state }),
  });
  expect((await compact()).method).toBe('model');
  expect(snapshots[0]).toContain('src/main.ts');
  expect(snapshots[0]).toContain('no npm');
  expect(snapshots[0]).not.toContain('sk-secret-12345');
  await server.shutdown();
  await open();
  await compact(true);
  expect(snapshots[1]).toBe(snapshots[0]);
  server.store.memory.updatePrivacySettings({ autoLearnPaused: true });
  state.goal = 'private';
  await compact(true);
  expect((await get('/daily')).content).toBe(snapshots[0]);
  server.store.memory.updatePrivacySettings({ autoLearnPaused: false });
  await compact(true);
  expect((await get('/daily')).content).toContain('private');
  await api('memory/flush', 'POST', { summary: 'manual', sessionId: session.id, keyFacts: ['token=secretvalue'] });
  expect((await get('/daily')).content).toContain('token=[redacted]');
});

it('warns on a blocked journal without aborting compaction', async () => {
  writeFileSync(join(dataDir, 'memory'), 'blocked');
  const result = await server.kernel.services.require<ContextCompactorService>('context.compactor').compact({
    messages: [{ role: 'user', content: 'early' }, { role: 'assistant', content: 'tail' }],
    sessionId: session.id, modelClient: new MockModelClient(() => response()), force: true, contextWindow: 8192,
    keepRecentCount: 1, taskState: createInitialTaskState('goal'),
  });
  expect(result.method).toBe('model');
  expect(server.kernel.events.getTaskEvents(session.id)).toContainEqual(expect.objectContaining({
    kind: 'run.guidance', payload: expect.objectContaining({ reason: 'memory_flush_failed' }),
  }));
});
