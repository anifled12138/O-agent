import { once } from 'node:events';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureWorkspaceSnapshot } from '@harness/dag';
import { MockModelClient } from '@harness/provider';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

let server: HarnessServerApp;
let dir: string;

async function start() {
  server = new HarnessServerApp({
    webDistDir: path.resolve('apps/web/dist'),
    dataDir: dir, runtimeId: 'local', runtimeName: 'preview', runtimeKind: 'local',
    masterSecret: 'branch-preview-test-secret',
  });
  await server.init();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await fs.rm(dir, { recursive: true, force: true });
});

async function createSession() {
  const res = await server.app.request('/api/v2/sessions', { method: 'POST', body: JSON.stringify({ title: 'Branch preview' }) });
  return (await res.json() as { session: ChatSession }).session;
}

async function setup() {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-preview-'));
  await start();
  const { id, workspaceDir: root } = await createSession();
  const file = (name: string) => path.join(root, name);
  await fs.writeFile(file('main.txt'), 'original');
  await fs.writeFile(file('old.txt'), 'restore me');
  const branch = await server.branchManager.openBranch(id, 'experiment');
  const url = `/api/v2/sessions/${id}/branches/${branch.id}`;
  const preview = async () => {
    const res = await server.app.request(url + '/preview');
    expect(res.status).toBe(200);
    return await res.json() as NonNullable<Awaited<ReturnType<typeof server.branchManager.previewBranch>>>;
  };
  const post = (action: string, revision?: string) => server.app.request(url + '/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision }),
  });
  async function edit(step: string, change: () => Promise<void>) {
    const ws = server.store.workspace;
    ws.begin(id, step, step, await ws.cas.capture(root, true), root);
    await change();
    ws.finish(id, step, await ws.cas.capture(root, true), []);
  }
  async function checkpoint(key: string, createdAt = new Date().toISOString()) {
    const snap = await captureWorkspaceSnapshot(root);
    server.store.saveCheckpoint({ sessionId: id, id: key, createdAt,
      workspaceTreeHash: snap.workspaceTreeHash, snapshot: snap.workspaceSnapshot });
  }
  return { id, root, file, branch, url, preview, post, edit, checkpoint };
}

it('previews real file hashes and staged assets, then verifies abort and the historical view', async () => {
  const { id, root, file, branch, preview, post, edit } = await setup();
  await edit('edit', async () => {
    await fs.writeFile(file('main.txt'), 'modified');
    await fs.unlink(file('old.txt'));
    await fs.writeFile(file('new.txt'), 'new');
  });
  const scope = { sessionId: id, branchId: branch.id };
  await server.branchManager.stageTool({ ...scope, workspaceDir: root, name: 'double_it',
    description: 'double', sourceCode: '(input) => ({ result: Number(input.x || 0) * 2 })' });
  server.branchManager.stageNote({ ...scope, title: 'draft', content: 'private contents' });
  server.branchManager.stageAutomation({ ...scope, name: 'daily', cronExpression: '0 8 * * *', prompt: 'check' });
  const view = await preview();
  expect(view.workspaceDiff).toEqual({ available: true, added: ['new.txt'], modified: ['main.txt'],
    deleted: ['old.txt'], totalChanged: 3 });
  expect(view.abortDiff).toEqual({ available: true, added: ['old.txt'], modified: ['main.txt'],
    deleted: ['new.txt'], totalChanged: 3 });
  expect(view.stagedTools).toEqual([{ name: 'double_it', tier: 'L1_FRAGMENT', status: 'staged' }]);
  expect(view.stagedNotes).toEqual([{ title: 'draft', status: 'staged' }]);
  expect(view.stagedAutomations).toEqual([{ name: 'daily', cronExpr: '0 8 * * *', status: 'pending_commit' }]);
  expect((await post('abort', view.revision)).status).toBe(200);
  expect((await server.store.workspace.cas.capture(root, true)).workspaceTreeHash).toBe(branch.baseManifest!.workspaceTreeHash);
  expect(await fs.readFile(file('old.txt'), 'utf8')).toBe('restore me');
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('original');
  await expect(fs.stat(file('new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(server.kernel.listActiveCapabilities(branch.id).some(t => t.name === 'double_it')).toBe(false);
  expect(server.store.listScheduledJobs()).toHaveLength(0);
  expect(server.store.listNotes()).toHaveLength(0);
  expect(await preview()).toMatchObject({ status: 'aborted', workspaceDiff: { available: false, reason: expect.any(String) },
    stagedNotes: [{ status: 'aborted' }], stagedTools: [{ status: 'aborted' }], stagedAutomations: [{ status: 'aborted' }] });
});

it('does not expose another session’s preview or manufacture an empty diff for a remote or missing workspace', async () => {
  const { id, root, url, preview } = await setup();
  const other = await createSession();
  for (const endpoint of [url.replace(id, other.id), url + '-unknown']) {
    expect((await server.app.request(endpoint + '/preview')).status).toBe(404);
  }
  const session = server.store.getSession(id)!;
  server.store.saveSession({ ...session, executionNodeId: 'remote' });
  const capture = vi.spyOn(server.store.workspace.cas, 'capture');
  expect((await preview()).workspaceDiff).toMatchObject({ available: false, reason: expect.any(String), totalChanged: -1 });
  server.store.saveSession(session);
  await fs.rename(root, root + '-moved');
  expect((await preview()).workspaceDiff.available).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('requires fresh verification after checkpoint restore and publishes only the reverified branch', async () => {
  const { file, id, branch, preview, post } = await setup();
  async function run(content: string) {
    const message = await runRealAgentTurn({
      session: server.store.getSession(id)!, userContent: 'edit main.txt',
      modelClient: new MockModelClient((_request, index) => ({
        model: 'mock', latencyMs: 1, content: index < 2 ? 'editing' : 'done',
        usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
        finishReason: index < 2 ? 'tool_calls' : 'stop',
        toolCalls: index === 0 ? [{ id: 'read_' + content, name: 'read_file', arguments: { path: 'main.txt' } }]
          : index === 1 ? [{ id: 'write_' + content, name: 'write_file', arguments: { path: 'main.txt', content } }] : [],
      })),
      kernel: server.kernel, bootstrap: server.bootstrap, store: server.store,
      hooks: server.runtimeHooks, branchManager: server.branchManager,
      signal: new AbortController().signal, approvalBroker: server.approvalBroker,
      emit: event => {
        if (event.type === 'approval_required') server.approvalBroker.resolve(event.approval.id, 'allow', id);
      },
    });
    expect(message.toolCalls.at(-1)).toMatchObject({ name: 'write_file', status: 'done' });
    expect(message.verification?.status).toBe('passed');
  }
  server.branchManager.stageNote({ sessionId: id, branchId: branch.id, title: 'publish', content: 'verified' });
  await run('wrong');
  const first = await preview();
  expect(first.previousCheckpointId).toBeTruthy();
  expect((await post(`checkpoints/${first.previousCheckpointId}/restore`, first.revision)).status).toBe(200);
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('original');
  expect((await post('commit', (await preview()).revision)).status).toBe(400);
  expect(server.store.listNotes()).toHaveLength(0);
  await run('correct');
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('correct');
  const merged = await post('commit', (await preview()).revision);
  expect(merged.status, await merged.text()).toBe(200);
  expect(server.store.listNotes()).toMatchObject([{ title: 'publish', enabled: true }]);
  expect(server.store.getSession(id)?.activeBranchId).toBeNull();
  expect(await preview()).toMatchObject({ status: 'committed', workspaceDiff: { available: false } });
});

it('rejects stale confirmation and distinguishes external edits from the real abort target', async () => {
  const { file, preview, post, branch, id, url } = await setup();
  const first = await preview();
  const bad = await server.app.request(url + '/abort', { method: 'POST', body: '{"revision":' });
  expect(bad.status).toBe(400);
  await fs.writeFile(file('mine.txt'), 'external');
  expect((await post('abort', first.revision)).status).toBe(400);
  const fresh = await preview();
  expect(fresh.workspaceDiff.added).toEqual(['mine.txt']);
  expect(fresh.abortDiff.totalChanged).toBe(0);
  server.branchManager.stageNote({ branchId: branch.id, sessionId: id, title: 'late', content: 'new' });
  expect((await post('abort', fresh.revision)).status).toBe(400);
  expect(server.store.getSession(id)?.activeBranchId).toBe(branch.id);
  expect((await post('abort', (await preview()).revision)).status).toBe(200);
  expect(await fs.readFile(file('mine.txt'), 'utf8')).toBe('external');
});

it('restores the previous distinct in-branch checkpoint, compensates failed publication and survives restart', async () => {
  const { file, branch, id, checkpoint, edit, preview, post } = await setup();
  await checkpoint('earlier', '2000-01-01T00:00:00.000Z');
  await edit('one', () => fs.writeFile(file('main.txt'), 'keep'));
  await checkpoint('first');
  await edit('two', () => fs.writeFile(file('main.txt'), 'mistake'));
  await checkpoint('duplicate');
  server.branchManager.stageNote({ sessionId: id, branchId: branch.id, title: 'keep draft', content: 'note' });
  const view = await preview();
  expect(view.branchCheckpoints).toEqual(['duplicate', 'first'].map(key => ({
    id: key, fileCount: 2, createdAt: server.store.getCheckpoint(key)!.createdAt,
  })));
  expect(view.previousCheckpointId).toBe('first');
  expect((await post('checkpoints/earlier/restore', view.revision)).status).toBe(409);
  vi.spyOn(server.store, 'updateSessionPlanSteps').mockImplementationOnce(() => { throw new Error('write failed'); });
  expect((await post('checkpoints/first/restore', view.revision)).status).toBe(409);
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('mistake');
  expect(server.store.workspace.history(id).at(-1)?.state).toBe('recorded');
  expect((await post('checkpoints/first/restore', (await preview()).revision)).status).toBe(200);
  await server.shutdown();
  await start();
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('keep');
  expect(server.store.getSession(id)?.activeBranchId).toBe(branch.id);
  expect(server.store.workspace.history(id).at(-1)?.after?.workspaceTreeHash).toBe(server.store.getCheckpoint('first')!.workspaceTreeHash);
  const after = await preview();
  expect(after.previousCheckpointId).toBeUndefined();
  expect(after.stagedNotes).toEqual([{ title: 'keep draft', status: 'staged' }]);
  expect((await post('abort', after.revision)).status).toBe(200);
  expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('original');
});

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('opens the branch directly, previews fresh changes and restores files from the dialog', async () => {
  const { file, id, branch, edit, checkpoint } = await setup();
  await edit('keep', () => fs.writeFile(file('main.txt'), 'keep'));
  await checkpoint('saved');
  const listener = createServer(getRequestListener(server.app.fetch));
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  try {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => localStorage.setItem('o_agent_onboarding_seen_v2', '1'));
    await page.goto('http://127.0.0.1:' + address.port);
    await page.getByText('Branch preview', { exact: true }).first().click();
    const chip = page.getByRole('button', { name: /探索分支中/ });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await chip.click();
    await page.getByText('修改 1', { exact: true }).waitFor();
    await page.getByRole('button', { name: /高级演进/ }).click();
    await chip.click();
    await page.getByText('修改 1', { exact: true }).waitFor();
    await edit('discard', () => fs.writeFile(file('late.txt'), 'late'));
    await button('合并到主线').click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('late.txt').waitFor();
    await button('取消').click();
    await button('放弃分支').click();
    await dialog.getByText('late.txt').filter({ visible: true }).waitFor();
    expect(await dialog.locator('button:focus').textContent()).toBe('取消');
    await dialog.getByText(/查看这次回退会影响的/).click();
    await dialog.locator('details').getByText('late.txt').waitFor();
    await button('仅回退到分支内上一个检查点（保留分支）').click();
    await dialog.waitFor({ state: 'detached' });
    expect(server.store.getSession(id)?.activeBranchId).toBe(branch.id);
    await expect(fs.stat(file('late.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('keep');
    await button('放弃分支').click();
    await button('确认放弃整个分支').click();
    await chip.waitFor({ state: 'detached' });
    expect(await fs.readFile(file('main.txt'), 'utf8')).toBe('original');
  } finally {
    await browser.close();
    listener.close();
  }
});
