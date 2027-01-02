import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium, type Locator, type Page } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import { pitfallId } from '../../server/src/store-memory.js';

const live = it.runIf(process.env.HARNESS_BROWSER_UI === '1');

async function workbench(steering?: string, dataDir = ':memory:', desktop = true) {
  const createApp = () => new HarnessServerApp({
    dataDir, runtimeId: 'v5', runtimeName: 'V5', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  let server = createApp();
  await server.init();
  onTestFinished(() => server.shutdown());
  const listener = createServer(getRequestListener(request => server.app.fetch(request)));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  onTestFinished(() => new Promise<void>((resolve, reject) =>
    listener.close(error => error ? reject(error) : resolve())));
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const host = 'http://127.0.0.1:' + addr.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(() => browser.close());
  const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 900 } });
  if (desktop) await page.addInitScript(() => {
    Object.assign(globalThis, { oDesktop: { isDesktop: true, platform: 'win32' } });
  });
  const post = async (route: string, data: object) =>
    (await page.request.post(route, { data, failOnStatusCode: true })).json();
  await post('/api/v2/providers', {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  });
  const { session } = await post('/api/v2/sessions', { title: 'V5 workbench' });
  const route = '/api/v2/sessions/' + session.id;
  const pending = async () => (await (await page.request.get(route, { failOnStatusCode: true })).json()).pendingSteering;
  if (steering) await post(route + '/steer', { content: steering, mode: 'steer' });
  await page.goto('/');
  await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
  await page.getByLabel('更多操作').waitFor();
  async function restart() {
    await page.goto('about:blank');
    await server.shutdown();
    server = createApp();
    await server.init();
    await page.goto(host);
  }
  return { page, pending, post, restart, session, get store() { return server.store; } };
}

async function openAction(page: Page, name: string) {
  await page.getByLabel('更多操作').click();
  await page.getByRole('menuitem').filter({ hasText: name }).click();
}

live('clears the Windows caption controls on all three desktop overlays', async () => {
  const { page } = await workbench();
  // Windows titleBarOverlay geometry from desktopSafeArea.
  const top = 48, captionWidth = 140;
  async function checkSurface(name: string) {
    const surface = page.locator(`[data-oa-overlay-surface="${name}"]`);
    await surface.waitFor();
    for (const element of [surface, surface.locator(':scope > div').first()]) {
      expect((await element.boundingBox())!.y, name).toBeGreaterThanOrEqual(top);
    }
    return surface;
  }
  await openAction(page, '执行轨迹');
  const timeline = await checkSurface('trajectory-timeline');
  const close = timeline.getByLabel('关闭执行轨迹');
  const box = (await close.boundingBox())!;
  expect(box.y >= top || box.x + box.width <= page.viewportSize()!.width - captionWidth).toBe(true);
  await close.click();
  await timeline.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+k');
  const palette = await checkSurface('command-palette');
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '快速上手引导' }).click();
  await checkSurface('onboarding');
});

live('switches a single drawer header from tasks through details to changes', async () => {
  const { page } = await workbench();
  await openAction(page, '后台任务');
  const header = page.getByLabel('切换右侧面板');
  const drawer = page.locator('aside').filter({ has: header });
  async function checkHeader(title: string) {
    await header.getByText(title, { exact: true }).waitFor();
    expect(await drawer.getByText(title, { exact: true }).count()).toBe(1);
  }
  await checkHeader('后台任务');
  await header.click();
  await page.getByRole('menuitem', { name: '任务详情' }).click();
  await checkHeader('任务详情');
  await drawer.getByText('自主学习记录', { exact: true }).waitFor();
  expect(await drawer.getByText('验收契约').count()).toBe(0);
  await header.click();
  await page.getByRole('menuitem', { name: '文件变更' }).click();
  await checkHeader('文件变更');
});

live('distinguishes system plugin details from custom versions', async () => {
  const { page } = await workbench();
  await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: /^扩展/ }).click();
  await page.getByRole('button', { name: '自定义插件与版本' }).waitFor();
  await page.getByRole('button', { name: /^系统插件/ }).click();
  const list = page.locator('aside').filter({ has: page.getByPlaceholder('搜索系统插件或工具名...') });
  await list.getByRole('button').filter({ hasText: 'run_command' }).click();
  await page.locator('h2 ~ span').filter({ hasText: /^系统插件$/ }).waitFor();
  await page.getByRole('button', { name: '派生自定义副本' }).click();
  await page.getByRole('button', { name: '启用自定义覆盖' }).click();
  await page.getByText('当前覆盖', { exact: true }).waitFor();
  const system = async () => (await (await page.request.get('/api/v2/plugin-registry/core%3Aterminal')).json()).plugin;
  const { overrideBundleId } = await system();
  expect(overrideBundleId).toMatch(/^fork\./);
  await page.getByRole('button', { name: '自定义插件与版本' }).click();
  await page.getByText('派生自 core:terminal', { exact: true }).waitFor();
  await page.getByRole('button', { name: '恢复系统默认' }).click();
  await page.getByRole('button', { name: '设为系统覆盖' }).waitFor();
  expect(await system()).toMatchObject({ hasUserOverride: false, runtime: { state: 'mounted' } });
  expect((await (await page.request.get('/api/v2/plugin-registry/' + overrideBundleId)).json()).plugin)
    .toMatchObject({ lifecycle: 'disabled', runtime: { state: 'unmounted' } });
});

live('persists queue mode and text changes and withdraws the pending item', async () => {
  const content = 'Review the workspace';
  const { page, pending } = await workbench(content);
  const queue = page.locator('[data-oa-region="composer-steering-queue"]');
  await queue.getByText(content, { exact: true }).waitFor();
  const [item] = await pending();
  expect(item).toMatchObject({ content, mode: 'steer' });
  await queue.getByRole('button', { name: '插话', exact: true }).click();
  await queue.getByRole('button', { name: '排队', exact: true }).waitFor();
  await queue.getByLabel('编辑队列消息').click();
  const edited = 'Review the command logs';
  await queue.getByRole('textbox').fill(edited);
  await queue.getByLabel('保存修改').click();
  await queue.getByText(edited, { exact: true }).waitFor();
  expect(await pending()).toMatchObject([{ id: item.id, mode: 'follow_up', content: edited }]);
  await queue.getByLabel('撤回队列消息').click();
  await queue.waitFor({ state: 'detached' });
  expect(await pending()).toEqual([]);
});

live('compares archived files and retains deprecation across a server restart', async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), 'v5-plugin-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const { page, post, restart } = await workbench(undefined, dataDir);
  const id = 'custom.compare';
  const route = '/api/v2/plugin-registry/' + id;
  const read = async () => (await (await page.request.get(route, { failOnStatusCode: true })).json()).plugin;
  for (const version of ['1.0.0', '1.1.0']) {
    await post('/api/v2/plugin-bundles/import', { bundle: {
      format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
      manifest: { id, name: 'Compare', version, apiVersion: 2, description: 'Compare revisions',
        tools: [{ name: 'compare_probe', description: 'probe', entry: 'probe.js' }] },
      files: { 'probe.js': `() => ({ version: "${version}" })`, [version + '.txt']: version },
    } });
  }
  async function openBundles() {
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: /^扩展/ }).click();
    await page.getByRole('button', { name: '自定义插件与版本' }).click();
    await page.getByRole('button').filter({ hasText: id }).click();
  }
  await openBundles();
  const response = page.waitForResponse(r => r.url().endsWith(route + '/diff?from=1.0.0&to=1.1.0'));
  await page.getByRole('button', { name: '对比当前版本' }).click();
  const { changedFiles } = await (await response).json();
  expect(changedFiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: '1.0.0.txt', status: 'removed' }),
    expect.objectContaining({ path: '1.1.0.txt', status: 'added' }),
    expect.objectContaining({ path: 'probe.js', status: 'modified' }),
  ]));
  const diff = page.getByRole('region', { name: '版本对比' });
  for (const file of changedFiles) {
    await diff.getByText(file.path, { exact: true }).waitFor();
    for (const preview of [file.before, file.after]) {
      if (preview) await diff.getByText(preview, { exact: true }).waitFor();
    }
  }
  await diff.getByRole('button', { name: '关闭对比' }).click();
  await diff.waitFor({ state: 'detached' });
  // A second client changes the generation while the pane is open.
  const original = await read();
  await post(route + '/operations', { action: 'disable', expectedGeneration: original.generation });
  const conflict = page.waitForResponse(r => r.url().endsWith(route + '/operations'));
  const deprecate = page.getByRole('button', { name: '标记废弃' });
  await deprecate.click();
  expect((await conflict).status()).toBe(409);
  await page.getByText('disabled', { exact: true }).waitFor();
  const { generation, lifecycle } = await read();
  expect(lifecycle).toBe('disabled');
  await deprecate.click();
  await page.getByText('deprecated', { exact: true }).waitFor();
  const deprecated = await read();
  expect(deprecated.generation).toBeGreaterThan(generation);
  expect(deprecated).toMatchObject({ lifecycle: 'deprecated', runtime: { state: 'unmounted' } });
  await restart();
  await openBundles();
  await page.getByText('deprecated', { exact: true }).waitFor();
  expect(await read()).toMatchObject({ lifecycle: 'deprecated', generation: deprecated.generation });
  await page.getByRole('button', { name: '恢复启用' }).click();
  await page.getByText('enabled', { exact: true }).waitFor();
  expect(await read()).toMatchObject({ appliedVersion: '1.1.0', runtime: { state: 'mounted' } });
});

async function persistedWorkbench() {
  const dataDir = await mkdtemp(resolve(tmpdir(), 'v5-evolution-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  return workbench(undefined, dataDir, false);
}

live('verifies heartbeat settings, checklist and manual ledger after reload and restart', async () => {
  const dataDir = await mkdtemp(resolve(tmpdir(), 'v6-heartbeat-'));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const app = await workbench(undefined, dataDir);
  const { page } = app;
  const path = resolve(dataDir, 'HEARTBEAT.md');
  const checklist = '# 心跳清单\n\n- [x] 已核对后台任务\n';
  const panel = page.getByRole('region', { name: '自主心跳巡检' });
  const editor = panel.getByLabel('HEARTBEAT.md', { exact: true });
  const toggle = panel.getByRole('switch', { name: '启用定时心跳' });
  const minutes = panel.getByRole('spinbutton');
  const runNow = panel.getByRole('button', { name: '立即巡检' });
  async function openPanel() {
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '定时', exact: true }).click();
    await panel.getByText(path, { exact: true }).waitFor();
    await page.getByRole('heading', { name: '定时任务' }).waitFor();
  }
  await openPanel();
  await panel.getByText('已关闭', { exact: true }).waitFor();
  await editor.fill(checklist);
  await panel.getByRole('button', { name: '保存清单' }).click();
  await page.getByText('心跳清单已保存', { exact: true }).waitFor();
  expect(await readFile(path, 'utf8')).toBe(checklist);
  await toggle.check();
  await minutes.fill('45');
  await panel.getByRole('button', { name: '15 分钟', exact: true }).click();
  await panel.getByLabel('开始', { exact: true }).fill('08:15');
  await panel.getByLabel('结束', { exact: true }).fill('22:30');
  await panel.getByLabel('空闲时自动整理记忆').uncheck();
  expect(await runNow.isDisabled()).toBe(true);
  await panel.getByRole('button', { name: '保存配置' }).click();
  await panel.getByText('已启用', { exact: true }).waitFor();
  const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/ops/heartbeat/run'));
  await runNow.click();
  const { run } = await (await response).json();
  expect(run).toMatchObject({ triggeredBy: 'manual', outcome: 'ok_skipped', tokensUsed: 0, error: null });
  async function verify() {
    const row = panel.locator(`tr[data-run-id="${run.id}"]`);
    await row.getByText('零消耗跳过', { exact: true }).waitFor();
    expect(await row.innerText()).toContain(run.summary);
    expect(await toggle.isChecked()).toBe(true);
    expect(await minutes.inputValue()).toBe('15');
    expect(await panel.getByLabel('开始', { exact: true }).inputValue()).toBe('08:15');
    expect(await editor.inputValue()).toBe(checklist);
    expect(await readFile(path, 'utf8')).toBe(checklist);
    expect(app.store.getSetting('heartbeat_config', null)).toMatchObject({
      enabled: true, intervalMinutes: 15, activeStart: '08:15', activeEnd: '22:30', autoConsolidateMemory: false,
    });
    expect(app.store.ops.listHeartbeatRuns()).toContainEqual(run);
  }
  await verify();
  await page.reload();
  await openPanel();
  await verify();
  await app.restart();
  await openPanel();
  await verify();
});

live('retains the heartbeat draft when a concurrent checklist write wins before readback', async () => {
  const { page } = await persistedWorkbench();
  await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '定时', exact: true }).click();
  const editor = page.getByLabel('HEARTBEAT.md', { exact: true });
  const save = page.getByRole('button', { name: '保存清单', exact: true });
  const draft = '# 本地修改\n';
  await editor.fill(draft);
  const route = '/api/v2/ops/heartbeat/checklist';
  await page.route(route, async request => {
    const response = await request.fetch();
    await page.request.put(route, { data: { content: '# 另一位用户修改' }, failOnStatusCode: true });
    await request.fulfill({ response });
  }, { times: 1 });
  await save.click();
  await page.getByText('心跳清单回读不一致，请核对后重试', { exact: true }).waitFor();
  expect(await editor.inputValue()).toBe(draft);
  await save.click();
  await page.getByText('心跳清单已保存', { exact: true }).waitFor();
  expect(await (await page.request.get(route, { failOnStatusCode: true })).json()).toMatchObject({ content: draft });
});

async function checkLayout(section: Locator) {
  await section.scrollIntoViewIfNeeded();
  expect(await section.evaluate(root => {
    const bounds = root.getBoundingClientRect();
    return [root, ...root.querySelectorAll<HTMLElement>('*')].filter(el => {
      const rect = el.getBoundingClientRect();
      if (!rect.width) return false;
      return (el.scrollWidth > el.clientWidth && el.clientWidth > 0) ||
        rect.left < Math.max(0, bounds.left) || rect.right > Math.min(innerWidth, bounds.right);
    }).map(el => el.outerHTML);
  })).toEqual([]);
}

live('reads active owners and reconciles the exact SQLite backlog across reload', async () => {
  const { page, store, session } = await persistedWorkbench();
  const db = store.getRawDb();
  for (const id of ['legacy-a', 'legacy-b', 'legacy-c']) {
    store.memory.propose({ id, workspaceHash: 'ws', kind: 'immunity_card', title: id,
      summary: 'Missing legacy card', payload: { cardId: id }, confidence: 1 });
  }
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  expect(exited.status).toBe(0);
  const now = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO runs (id, session_id, status, budget_json, usage_json,
    owner_runtime_id, owner_pid, workspace_dir, user_prompt, created_at, updated_at)
    VALUES (?, ?, 'running', '{}', '{}', 'v5', ?, ?, 'diagnostic', ?, ?)`);
  insert.run('live', session.id, process.pid, session.workspaceDir, now, now);
  const staleId = 'stale-' + session.id + '-' + session.id;
  insert.run(staleId, session.id, exited.pid, session.workspaceDir, now, now);
  const card = page.getByRole('region', { name: 'V5 运行态诊断' });
  const reconcile = card.getByRole('button', { name: '一键整理待审核建议' });
  async function openDiagnostics() {
    await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '监控', exact: true }).click();
    await card.waitFor();
  }
  async function verifyCounts(expected: number) {
    const pending = db.prepare("SELECT count(*) AS n FROM evolution_inbox WHERE status='pending'").get()!.n;
    expect(pending).toBe(expected);
    const runs = db.prepare("SELECT id, owner_pid FROM runs WHERE status='running'").all();
    const stale = runs.filter(row => row.owner_pid === exited.pid);
    expect(runs).toHaveLength(2);
    expect(stale.map(row => row.id)).toEqual([staleId]);
    await card.getByText('待整理进化建议 ' + pending, { exact: true }).waitFor();
    await card.getByText('活跃运行 ' + runs.length, { exact: true }).waitFor();
    await card.getByText('僵死运行 ' + stale.length, { exact: true }).waitFor();
    expect(await reconcile.count()).toBe(expected ? 1 : 0);
  }
  await openDiagnostics();
  await verifyCounts(3);
  await card.getByText('查看僵死运行 ID').click();
  await card.getByText(staleId, { exact: true }).waitFor();
  for (const width of [420, 340]) {
    await card.evaluate((el, w) => { el.style.width = w + 'px'; }, width);
    expect((await card.boundingBox())!.width).toBe(width);
    await checkLayout(card);
  }
  const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/evolution/reconcile'));
  await reconcile.click();
  expect(await (await response).json()).toMatchObject({ archivedCount: 3, pendingHumanApprovalCount: 0 });
  await verifyCounts(0);
  await page.reload();
  await openDiagnostics();
  await verifyCounts(0);
  expect(db.prepare("SELECT count(*) AS n FROM evolution_inbox WHERE status='dismissed'").get()!.n).toBe(3);
});

live('undoes a real automatic activation and retains its reversal in the narrow learning drawer', async () => {
  const app = await persistedWorkbench();
  const { page, session, store } = app;
  const now = new Date().toISOString();
  const card = {
    id: 'learned-path', workspaceHash: 'ws', toolName: 'read_file', errorPattern: 'File missing',
    failureClass: 'execution_error', avoidAction: 'Read old path', recommendedFix: 'read_file(current.txt)',
    confidence: 1, hits: 0, falsePositives: 0, confirmations: 0, status: 'candidate', createdAt: now, updatedAt: now,
  } as const;
  store.evolution.saveVerifiedCard(card);
  for (const run of ['first', 'second']) store.evolution.recordRecovery(card, run, false);
  const read = () => app.store.getRawDb().prepare(`SELECT id, action, reason, automated, reversible, reverted_at
    FROM evolution_decisions WHERE target_id=?`).get(card.id)!;
  const decision = read();
  expect(decision).toMatchObject({ action: 'auto_activated', automated: 1, reversible: 1, reverted_at: null });
  expect(store.evolution.getImmunityCard(card.id)?.status).toBe('active');
  expect(store.memory.get(pitfallId(card.id))?.enabled).toBe(true);
  const learning = page.locator('section').filter({ has: page.getByText('自主学习记录', { exact: true }) });
  const undo = learning.getByRole('button', { name: '撤销', exact: true });
  async function openLearning() {
    await openAction(page, '任务详情');
    await learning.getByText('自主学习记录').click();
    await learning.getByText(String(decision.reason), { exact: true }).waitFor();
    await learning.getByText('auto_activated (immunity_card)', { exact: true }).waitFor();
  }
  async function checkWidths() {
    for (const width of [1440, 960]) {
      await page.setViewportSize({ width, height: 900 });
      await checkLayout(learning);
    }
    const drawer = page.locator('aside').filter({ has: learning });
    for (const width of [420, 340]) {
      await drawer.evaluate((el, w) => { el.style.width = w + 'px'; }, width);
      expect((await drawer.boundingBox())!.width).toBe(width);
      await checkLayout(learning);
    }
  }
  async function verifyUndo() {
    await learning.getByText('已撤销', { exact: true }).waitFor();
    expect(await undo.count()).toBe(0);
    expect(read()).toMatchObject({ id: decision.id, reversible: 0, reverted_at: expect.any(String) });
    expect(app.store.evolution.getImmunityCard(card.id)?.status).toBe('deprecated');
    expect(app.store.memory.get(pitfallId(card.id))).toMatchObject({ enabled: false, status: 'archived' });
    await checkWidths();
  }
  await openLearning();
  await undo.waitFor();
  await checkWidths();
  await undo.click();
  await verifyUndo();
  await page.reload();
  await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
  await openLearning();
  await verifyUndo();
  await app.restart();
  expect(read()).toMatchObject({ id: decision.id, reversible: 0, reverted_at: expect.any(String) });
  expect(app.store.memory.get(pitfallId(card.id))?.enabled).toBe(false);
});
