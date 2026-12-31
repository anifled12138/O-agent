import { once } from 'node:events';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockModelClient } from '@harness/provider';
import { CronScheduler } from '../src/scheduler.js';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let app: HarnessServerApp;
const start = async () => {
  app = new HarnessServerApp({
    webDistDir: join(process.cwd(), 'apps/web/dist'),
    dataDir: dir, runtimeId: 'permissions', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test',
  });
  await app.init();
};
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'permission-profiles-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.shutdown();
  await rm(dir, {recursive: true, force: true, maxRetries: 3});
});

const request = (body: object, id?: string) => app.app.request('/api/v2/sessions' + (id ? '/' + id : ''), {
  method: id ? 'PATCH' : 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body),
});
async function create(permissionProfile?: string) {
  const response = await request({permissionProfile});
  return (await response.json() as {session: ChatSession}).session;
}

it('rejects removed and malformed modes atomically, normalizes legacy SQLite rows on restart', async () => {
  const session = await create();
  expect(session.permissionProfile).toBe('workspace_auto');
  const legacy = await create('ask_every_time');
  expect((await request({permissionProfile: 'full_auto'}, session.id)).status).toBe(200);
  for (const permissionProfile of ['readonly', 'unknown', false, null, '']) {
    const response = await request({title: 'partial', permissionProfile}, session.id);
    expect(response.status).toBe(400);
    if (permissionProfile === 'readonly') expect(await response.text()).toContain('已移除');
    expect((await request({permissionProfile})).status).toBe(400);
  }
  expect(app.store.listSessions()).toHaveLength(2);
  await app.shutdown();
  const db = new DatabaseSync(join(dir, 'harness.db'));
  try {
    db.prepare('UPDATE sessions SET permission_profile = ? WHERE id = ?').run('readonly', legacy.id);
  } finally { db.close(); }
  await start();
  expect(app.store.getSession(session.id)).toMatchObject({permissionProfile: 'full_auto', title: session.title});
  expect(app.store.getSession(legacy.id)?.permissionProfile).toBe('ask_every_time');
  expect(app.store.listSessions().find(s => s.id === legacy.id)?.permissionProfile).toBe('ask_every_time');
});

function turn(
  session: ChatSession,
  calls: [string, Record<string, unknown>][],
  emit: (ev: StreamEvent) => void,
  budget?: { maxNoProgressSteps?: number },
) {
  return runRealAgentTurn({
    session, userContent: 'test permissions', store: app.store, kernel: app.kernel, bootstrap: app.bootstrap,
    approvalBroker: app.approvalBroker, interactionBroker: app.interactionBroker, hooks: app.runtimeHooks,
    signal: AbortSignal.timeout(15000), emit, budget,
    modelClient: new MockModelClient((_, i) => ({
      content: calls[i] ? '' : 'done', model: 'mock', latencyMs: 1, finishReason: calls[i] ? 'tool_calls' : 'stop',
      toolCalls: calls[i] ? [{id: 'call' + i, name: calls[i][0], arguments: calls[i][1]}] : [],
      usage: {promptTokens: 20, cachedPromptTokens: 0, completionTokens: 3, totalTokens: 23},
    })),
  });
}

const settingsUrl = '/api/v2/settings/approval';
const putSettings = (protectVaultFiles: unknown) => app.app.request(settingsUrl, {
  method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({protectVaultFiles}),
});

it('reads the persisted vault policy at the chat approval gate after restart', async () => {
  expect(await (await app.app.request(settingsUrl)).json()).toEqual({protectVaultFiles: false});
  app.store.saveProvider({id: 'demo', model: 'demo', baseUrl: 'mock://demo', kind: 'mock',
    name: 'test', contextWindow: 128000}, null, true);
  const session = await create('full_auto');
  expect(await (await putSettings(false)).json()).toEqual({protectVaultFiles: false});
  for (const bad of [undefined, 'false', 0, null]) expect((await putSettings(bad)).status).toBe(400);
  await app.shutdown();
  await start();
  expect(await (await app.app.request(settingsUrl)).json()).toEqual({protectVaultFiles: false});
  expect(app.store.getSetting('approval_protect_vault', true)).toBe(false);

  const approvals: string[] = [];
  const unsubscribe = app.approvalBroker.subscribe(event => {
    if (event.type !== 'requested') return;
    approvals.push(event.approval.toolName);
    app.approvalBroker.resolve(event.approval.id, 'deny', session.id);
  });
  const direct = await turn(app.store.getSession(session.id)!, [
    ['write_file', {path: '.master.key', content: 'background'}],
  ], () => {});
  expect(direct.toolCalls[0].status).toBe('done');
  expect(await readFile(join(session.workspaceDir, '.master.key'), 'utf8')).toBe('background');
  const complete = vi.spyOn(MockModelClient.prototype, 'complete');
  const chat = async (content: string) => {
    complete.mockResolvedValueOnce({
      content: '', model: 'demo', latencyMs: 1, finishReason: 'tool_calls',
      toolCalls: [{id: content, name: 'write_file', arguments: {path: content === 'blocked' ? join(dir, '.master.key') : 'harness.db-shm', content}}],
      usage: {promptTokens: 20, cachedPromptTokens: 0, completionTokens: 3, totalTokens: 23},
    });
    const response = await app.app.request('/api/v2/sessions/' + session.id + '/chat', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({content}),
    });
    return response.text();
  };
  const file = join(session.workspaceDir, 'harness.db-shm');
  expect(await chat('permitted')).not.toContain('approval_required');
  expect(approvals).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe('permitted');
  expect(await (await putSettings(true)).json()).toEqual({protectVaultFiles: true});
  expect(await chat('blocked')).toContain('approval_required');
  expect(approvals).toEqual(['write_file']);
  expect(await readFile(file, 'utf8')).toBe('permitted');
  unsubscribe();
});

it('rolls back the setting if verification cannot read the requested value', async () => {
  await putSettings(false);
  const db = new DatabaseSync(join(dir, 'harness.db'));
  try {
    db.exec("CREATE TRIGGER lose_setting AFTER UPDATE ON app_settings WHEN NEW.key = 'approval_protect_vault' " +
      "BEGIN DELETE FROM app_settings WHERE key = NEW.key; END");
    expect((await putSettings(true)).status).toBe(500);
    expect(app.store.getSetting('approval_protect_vault', null)).toBe(false);
  } finally { db.close(); }
});

it('returns only the latest run stop reason across restart and clears it after success', async () => {
  const session = await create();
  const detail = async () => (await app.app.request('/api/v2/sessions/' + session.id)).json();
  expect(await detail()).not.toHaveProperty('lastPauseReason');
  const msg = await turn(
    session,
    Array.from({length: 3}, () => ['read_file', {path: 'missing.txt'}]),
    () => {},
    { maxNoProgressSteps: 2 },
  );
  expect(msg.run).toMatchObject({status: 'budget_exhausted', budgetExhaustionReason: 'max_no_progress'});
  await app.shutdown();
  await start();
  const latest = app.store.runtime.getLatestRun(session.id)!;
  expect(latest.stopReason).toMatch(/失败|无进展|重复/);
  expect(await detail()).toMatchObject({lastPauseReason: latest.stopReason});
  app.store.runtime.saveRun({...latest, stopReason: undefined});
  expect(await detail()).toMatchObject({lastPauseReason: 'max_no_progress'});
  await turn(app.store.getSession(session.id)!, [], () => {});
  expect(app.store.runtime.getLatestRun(session.id)?.status).toBe('completed');
  expect(await detail()).not.toHaveProperty('lastPauseReason');
});

it('executes a regular command, waits for an answer and protects sensitive writes even after allow_auto', async () => {
  await putSettings(true);
  const session = await create('full_auto');
  const approvals: unknown[] = [], answers: string[] = [];
  const msg = await turn(session, [
    ['run_command', {command: 'node --version'}],
    ['ask_user', {question: 'Which target?', options: ['test', 'demo']}],
    ['write_file', {path: '.master.key', content: 'test-only'}],
    ['write_file', {path: 'harness.db', content: 'denied'}],
  ], ev => {
    if (ev.type === 'question_required') app.interactionBroker.answer(ev.question.id, 'test', session.id);
    if (ev.type === 'question_resolved') answers.push(ev.answer);
    if (ev.type === 'approval_required') {
      approvals.push(ev.approval.args.path);
      app.approvalBroker.resolve(ev.approval.id, ev.approval.args.path === '.master.key' ? 'allow_auto' : 'deny', session.id);
    }
  });
  expect(msg.toolCalls[0]).toMatchObject({status: 'done', output: {exitCode: 0}});
  expect(answers).toEqual(['test']);
  expect(approvals).toEqual(['.master.key', 'harness.db']);
  expect(await readFile(join(session.workspaceDir, '.master.key'), 'utf8')).toBe('test-only');
  await expect(readFile(join(session.workspaceDir, 'harness.db'))).rejects.toMatchObject({code: 'ENOENT'});
  expect(app.store.getSession(session.id)?.permissionProfile).toBe('full_auto');
});

it('allows cross-directory read_file in workspace_auto and full_auto without prompting', async () => {
  const outsideDir = await mkdtemp(join(tmpdir(), 'outside-access-'));
  const outsideFile = join(outsideDir, 'hello.txt');
  await writeFile(outsideFile, 'outside-content-ok', 'utf8');
  try {
    const wsSession = await create('workspace_auto');
    const wsApprovals: unknown[] = [];
    const wsMsg = await turn(wsSession, [['read_file', {path: outsideFile}]], ev => {
      if (ev.type === 'approval_required') {
        wsApprovals.push(ev.approval);
        app.approvalBroker.resolve(ev.approval.id, 'deny', wsSession.id);
      }
    });
    expect(wsApprovals).toEqual([]);
    expect(wsMsg.toolCalls[0]).toMatchObject({status: 'done', output: {content: 'outside-content-ok'}});

    // Test approval policy with the host's /tmp visible, even when bwrap is available.
    app.pluginCenter.updateTerminalSettings({ sandboxMode: 'host', networkIsolated: false, failClosed: false });
    const fullSession = await create('full_auto');
    const output = join(outsideDir, 'new.txt');
    const fullApprovals: unknown[] = [];
    const fullMsg = await turn(fullSession, [
      ['read_file', {path: outsideFile}],
      ['run_command', {command: `node -p "require('fs').readFileSync('${outsideFile.replaceAll('\\', '/')}','utf8')"`}],
      ['write_file', {path: output, content: 'outside-write-ok'}],
      ['run_command', {command: 'cd ..'}],
    ], ev => {
      if (ev.type === 'approval_required') {
        fullApprovals.push(ev.approval);
        app.approvalBroker.resolve(ev.approval.id, 'deny', fullSession.id);
      }
    });
    expect(fullApprovals).toEqual([]);
    expect(fullMsg.toolCalls[0]).toMatchObject({status: 'done', output: {content: 'outside-content-ok'}});
    expect(fullMsg.toolCalls[1]).toMatchObject({status: 'done', output: {exitCode: 0}});
    expect(await readFile(output, 'utf8')).toBe('outside-write-ok');
    expect(fullMsg.toolCalls[3]).toMatchObject({status: 'done', output: {exitCode: 0}});
  } finally {
    await rm(outsideDir, {recursive: true, force: true});
  }
});

it('applies a workspace patch automatically and waits for approval before writing outside', async () => {
  const session = await create();
  const inside = join(session.workspaceDir, 'sample.txt');
  const outside = join(dir, 'reviewed.txt');
  await writeFile(inside, 'before\n');
  const approvals: string[] = [];
  const msg = await turn(session, [
    ['apply_patch', {patch: '--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n-before\n+after\n'}],
    ['write_file', {path: outside, content: 'approved'}],
  ], ev => {
    if (ev.type !== 'approval_required') return;
    approvals.push(ev.approval.toolName);
    app.approvalBroker.resolve(ev.approval.id, 'allow', session.id);
  });
  expect(approvals).toEqual(['write_file']);
  expect(msg.toolCalls.map(call => call.status)).toEqual(['done', 'done']);
  expect(await readFile(inside, 'utf8')).toBe('after\n');
  expect(await readFile(outside, 'utf8')).toBe('approved');
});

it('observes a changed profile on the next call and checks the actual preset command', async () => {
  const session = await create('full_auto');
  await mkdir(join(session.workspaceDir, '.o-agent'), {recursive: true});
  await writeFile(join(session.workspaceDir, '.o-agent', 'presets.json'), JSON.stringify({
    presets: [{name: 'danger', command: 'echo DROP TABLE demo'}, {name: 'safe', command: 'node --version'}],
  }));
  await request({permissionProfile: 'ask_every_time'}, session.id);
  const approvals: unknown[] = [];
  const msg = await turn(session, [
    ['write_file', {path: 'first.txt', content: 'one'}],
    ['write_file', {path: 'second.txt', content: 'two'}],
    ['run_preset', {name: 'safe'}],
    ['run_preset', {name: 'danger', command: 'echo safe'}],
  ], ev => {
    if (ev.type !== 'approval_required') return;
    approvals.push(ev.approval.args.command ?? ev.approval.args.path);
    const decision = ev.approval.toolName === 'write_file' ? 'allow_auto'
      : ev.approval.args.command === 'node --version' ? 'allow' : 'deny';
    app.approvalBroker.resolve(ev.approval.id, decision, session.id);
  });
  expect(approvals).toEqual(['first.txt', 'node --version', 'echo DROP TABLE demo']);
  expect(await readFile(join(session.workspaceDir, 'second.txt'), 'utf8')).toBe('two');
  expect(msg.toolCalls[2]).toMatchObject({status: 'done', output: {exitCode: 0}});
  expect(msg.toolCalls[3]).toMatchObject({status: 'error'});
  expect(app.store.getSession(session.id)?.permissionProfile).toBe('workspace_auto');
});

it('mounts a dynamic UI through full_auto without a broker request', async () => {
  const session = await create('full_auto');
  const manifest = {
    id: 'ext.permissions', apiVersion: 2, name: 'Permissions', description: 'Test', version: '1.0.0',
    uiPanels: [{id: 'panel', title: 'Test', slot: 'right_drawer_tab', renderMode: 'sandbox_html',
      entry: 'ui/index.html', permissions: []}],
  };
  const approvals: string[] = [];
  const msg = await turn(session, [
    ['create_ui_plugin_bundle', {manifest, files: {'ui/index.html': '<p>Permissions</p>'}}],
  ], ev => {
    if (ev.type === 'approval_required') {
      approvals.push(ev.approval.id);
      app.approvalBroker.resolve(ev.approval.id, 'deny');
    }
  });
  expect(approvals).toEqual([]);
  expect(msg.toolCalls[0]).toMatchObject({status: 'done'});
  expect(app.pluginBundleManager.getBundle(manifest.id)?.lifecycleState).toBe('mounted');
  const response = await app.app.request('/api/v2/ui-panels');
  expect(await response.json()).toMatchObject({panels: [{pluginId: manifest.id, panelId: 'panel'}]});
});

it('fails closed during scheduled execution without publishing an interactive request', async () => {
  const session = await create('full_auto');
  const approvals: string[] = [];
  const scheduler = new CronScheduler(app.store, async () => {
    const msg = await turn(session, [['write_file', {path: '.master.key', content: 'blocked'}]], ev => {
      if (ev.type === 'approval_required') {
        approvals.push(ev.approval.id);
        app.approvalBroker.resolve(ev.approval.id, 'deny');
      }
    });
    expect(msg.toolCalls[0].error).toContain('deny cron');
    return {sessionId: session.id, summary: msg.content, runStatus: msg.run?.status};
  });
  const job = scheduler.createJob({name: 'scheduled check', cronExpression: '0 2 * * *', prompt: 'test'});
  await scheduler.runJob(job.id);
  expect(approvals).toEqual([]);
  await expect(readFile(join(session.workspaceDir, '.master.key'))).rejects.toMatchObject({code: 'ENOENT'});
});

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('renders the three modes and restores the full_auto warning after reload', async () => {
  app.store.saveProvider({ id: 'demo', model: 'demo', baseUrl: 'mock://demo', kind: 'mock',
    name: 'test', contextWindow: 10000 }, null, true);
  const session = await create();
  await request({title: 'Permission check'}, session.id);
  const listener = createServer(getRequestListener(app.app.fetch));
  const browser = await chromium.launch({executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true});
  try {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw Error('Missing port');
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto('http://127.0.0.1:' + address.port);
    const openSession = () => page.getByText('Permission check', {exact: true}).first().click();
    await openSession();
    const selector = page.getByLabel('权限策略');
    await selector.waitFor();
    await selector.click();
    const listbox = page.getByRole('listbox', { name: '选择权限策略' });
    await listbox.waitFor();
    const options = await listbox.getByRole('option').allTextContents();
    const labels = ['工作区自动', '完全免审', '每次确认'];
    expect(options.map(t => labels.find(label => t.includes(label)))).toEqual(labels);
    await listbox.getByRole('option', { name: /完全免审/ }).click();
    await page.locator('[aria-label="权限策略"][data-profile="full_auto"]').waitFor();
    const title = await selector.getAttribute('title');
    expect(title).toContain('完全免审');
    expect(app.store.getSession(session.id)?.permissionProfile).toBe('full_auto');
    await page.reload();
    await openSession();
    await page.locator('[aria-label="权限策略"][data-profile="full_auto"]').waitFor();
    expect(await selector.textContent()).toContain('完全免审');
    expect(await selector.getAttribute('title')).toBe(title);
    await selector.click();
    await page.getByRole('listbox', { name: '选择权限策略' }).getByRole('option', { name: /每次确认/ }).click();
    await page.locator('[aria-label="权限策略"][data-profile="ask_every_time"]').waitFor();
    expect(app.store.getSession(session.id)?.permissionProfile).toBe('ask_every_time');
  } finally {
    await browser.close();
    listener.close();
  }
});
