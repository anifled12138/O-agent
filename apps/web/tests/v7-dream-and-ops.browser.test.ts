import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import { writeMemoryFile } from '../../server/src/memory-files.js';
import { computeWorkspaceHash } from '../../server/src/plugins/project-identity.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('consolidates project memory and restores archived cards from the editor', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dream-ui-')));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const workspaceHash = computeWorkspaceHash(workspaceDir);
  const server = new HarnessServerApp({
    dataDir, runtimeId: 'local', runtimeName: 'Dream', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  const listener = createServer(getRequestListener(server.app.fetch));
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await server.shutdown();
    rmSync(root, { recursive: true, force: true });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(() => browser.close());
  const baseURL = 'http://127.0.0.1:' + addr.port;
  const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 1000 } });
  await page.request.post('/api/v2/providers', { failOnStatusCode: true, data: {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: baseURL + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  } });
  const title = 'Dream workspace';
  await page.request.post('/api/v2/sessions', { data: { title, workspaceDir }, failOnStatusCode: true });
  mkdirSync(join(workspaceDir, 'src'));
  const deleted = join(workspaceDir, 'src/deleted.ts');
  writeFileSync(deleted, '');
  const card = server.store.memory.create({
    scope: 'workspace', workspaceHash, title: 'Old entry', content: 'See src/deleted.ts',
  });
  unlinkSync(deleted);
  const bullet = '- 已验证 使用 npm test 运行测试';
  writeMemoryFile({ dataDir }, 'daily', bullet);
  const initial = '# Project\n';
  const project = writeMemoryFile({ dataDir, workspaceDir }, 'project', initial);
  const disk = () => readFileSync(project.filePath, 'utf8');

  await page.goto('/');
  const sidebar = page.locator('[data-oa-region="sidebar"]');
  await sidebar.getByText(title, { exact: true }).click();
  await sidebar.getByRole('button', { name: /知识/ }).click();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await button('当前项目').click();
  const editor = page.getByRole('textbox', { name: 'MEMORY.md', exact: true });
  expect(await editor.inputValue()).toBe(initial);
  const run = button('整理记忆');
  const undo = button('撤销整理');

  // A promotion error after pruning must roll back the archive too.
  writeMemoryFile({ dataDir, workspaceDir }, 'project', '<!-- oa:auto-dream:start -->');
  await run.click();
  await page.getByText('Invalid auto-dream markers', { exact: true }).waitFor();
  expect(server.store.memory.get(card.id)).toMatchObject({ enabled: true, status: 'active' });
  expect(await undo.count()).toBe(0);
  writeMemoryFile({ dataDir, workspaceDir }, 'project', initial);

  await run.click();
  await page.getByText('归档失效记忆 1 条 / 写入项目记忆 1 条 / 生成技能 0 个', { exact: true }).waitFor();
  expect(server.store.memory.get(card.id)).toMatchObject({ enabled: false, status: 'archived' });
  const promoted = disk();
  expect(promoted).toContain(initial);
  expect(promoted).toContain(bullet);
  expect(await editor.inputValue()).toBe(promoted);

  // An external edit distinguishes genuine readback from a cached editor value.
  const edited = promoted + '\nExternal edit\n';
  writeMemoryFile({ dataDir, workspaceDir }, 'project', edited);
  await undo.click();
  await page.getByText('已撤销可恢复的更改，项目记忆保持不变', { exact: true }).waitFor();
  expect(await undo.count()).toBe(0);
  expect(server.store.memory.get(card.id)).toMatchObject({ enabled: true, status: 'active' });
  expect(server.store.evolution.activity(workspaceHash).decisions).toMatchObject([
    { action: 'pruned_stale', reversible: false, revertedAt: expect.any(String) },
  ]);
  expect(disk()).toBe(edited);
  expect(await editor.inputValue()).toBe(edited);

  writeFileSync(deleted, '');
  await run.click();
  await page.getByText('记忆已是最新状态', { exact: true }).waitFor();
  expect(await undo.count()).toBe(0);
  expect(disk()).toBe(edited);
  server.store.memory.updatePrivacySettings({ autoLearnPaused: true });
  await run.click();
  await page.getByText('隐私设置已暂停自动学习，本次未整理', { exact: true }).waitFor();
  expect(disk()).toBe(edited);
});
