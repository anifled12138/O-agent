import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureWorkspaceSnapshot } from '@harness/dag';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';
import type { ChatSession } from '../../server/src/store.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('checkpoint file undo', () => {
  it('restores only checked paths and requires explicit consent for external edits', async () => {
    const dataDir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'v15-undo-')));
    onTestFinished(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const server = new HarnessServerApp({
      dataDir, runtimeId: 'local', runtimeName: 'undo', runtimeKind: 'local',
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    });
    await server.init();
    onTestFinished(() => server.shutdown());
    const listener = createServer(getRequestListener(request => server.app.fetch(request)));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    onTestFinished(() => new Promise<void>((done, reject) =>
      listener.close(error => error ? reject(error) : done())));
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const baseURL = 'http://127.0.0.1:' + addr.port;
    const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
    onTestFinished(() => browser.close());
    const page = await browser.newPage({ baseURL });
    await page.request.post('/api/v2/providers', { failOnStatusCode: true, data: {
      id: 'demo', kind: 'openai', name: 'demo', baseUrl: baseURL + '/v1', apiKey: 'fake',
      model: 'demo', models: [{ id: 'demo', enabled: true }],
    } });
    const response = await page.request.post('/api/v2/sessions', {
      failOnStatusCode: true, data: { title: 'Scoped undo' },
    });
    const { session }: { session: ChatSession } = await response.json();
    const file = (name: string) => join(session.workspaceDir, name);
    expect(fs.existsSync(file('.git'))).toBe(false);
    fs.writeFileSync(file('keep.txt'), 'v1');
    fs.writeFileSync(file('revert.txt'), 'v1');
    const before = await captureWorkspaceSnapshot(session.workspaceDir);
    const createdAt = new Date().toISOString();
    server.store.saveCheckpoint({
      id: 'before', sessionId: session.id, createdAt, snapshot: before.workspaceSnapshot,
      workspaceTreeHash: before.workspaceTreeHash,
    });
    server.store.saveMessage({
      id: 'reply', sessionId: session.id, createdAt, checkpointId: 'before',
      role: 'assistant', content: 'Edited files', toolCalls: [],
    });
    fs.writeFileSync(file('keep.txt'), 'v2');
    fs.writeFileSync(file('revert.txt'), 'v2');
    fs.writeFileSync(file('extra.txt'), 'new');
    const after = await captureWorkspaceSnapshot(session.workspaceDir);
    server.store.saveSession({ ...session, lastWorkspaceManifest: after.manifest });

    await page.goto('/');
    const open = page.getByRole('button', { name: '按文件精准撤回' });
    const panel = page.getByRole('region', { name: '按文件撤回' });
    const checkbox = (name: string) => panel.getByRole('checkbox', { name, exact: true });
    const undo = panel.getByRole('button', { name: '撤回所选文件' });
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => localStorage.setItem('o_agent_theme', value), theme);
      await page.reload();
      await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
      await open.click();
      for (const name of ['keep.txt', 'revert.txt', 'extra.txt']) {
        await panel.getByText(name, { exact: true }).waitFor();
        expect(await checkbox(name).isChecked()).toBe(false);
      }
      expect(await undo.isDisabled()).toBe(true);
      expect(await panel.innerText()).not.toContain('\u00b7');
      expect(await panel.evaluate((el, dark) => {
        const sample = document.createElement('span');
        sample.style.color = dark ? 'var(--color-zinc-200)' : 'var(--color-zinc-700)';
        sample.style.backgroundColor = dark ? 'var(--color-zinc-900)' : 'white';
        el.append(sample);
        const actual = getComputedStyle(el);
        const expected = getComputedStyle(sample);
        const readable = actual.color === expected.color && actual.backgroundColor === expected.backgroundColor &&
          el.scrollWidth <= el.clientWidth;
        sample.remove();
        return readable;
      }, theme === 'dark')).toBe(true);
      if (theme === 'light') {
        await panel.getByText('全选').click();
        expect(await panel.locator('input:checked').count()).toBe(3);
        await panel.getByText('清空选择').click();
        expect(await undo.isDisabled()).toBe(true);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
      }
    }

    await checkbox('revert.txt').check();
    await checkbox('extra.txt').check();
    expect(await checkbox('keep.txt').isChecked()).toBe(false);
    await undo.click();
    await panel.getByText('已恢复 1 个文件 / 移除 1 个文件').waitFor();
    expect(fs.readFileSync(file('revert.txt'), 'utf8')).toBe('v1');
    expect(fs.existsSync(file('extra.txt'))).toBe(false);
    expect(fs.readFileSync(file('keep.txt'), 'utf8')).toBe('v2');

    const close = panel.getByRole('button', { name: '关闭按文件撤回' });
    await close.click();
    fs.writeFileSync(file('keep.txt'), 'external');
    await open.click();
    await checkbox('keep.txt').check();
    await undo.click();
    await panel.getByRole('alert').getByText('keep.txt', { exact: true }).waitFor();
    expect(fs.readFileSync(file('keep.txt'), 'utf8')).toBe('external');
    await panel.getByRole('button', { name: '忽略外部冲突并强制覆盖' }).click();
    await panel.getByText('已恢复 1 个文件 / 移除 0 个文件').waitFor();
    expect(fs.readFileSync(file('keep.txt'), 'utf8')).toBe('v1');
    await close.click();
    await open.click();
    await panel.getByText('当前工作区与该检查点一致，无文件差异').waitFor();
  });
});
