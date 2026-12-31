import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { workspaceCAS } from '@harness/dag';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

describe.skipIf(!process.env.HARNESS_BROWSER_UI)('CAS maintenance in Backup & Migration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('prunes only stale temporary files and preserves the snapshot across reloads', async () => {
    const dataDir = await mkdtemp(resolve(tmpdir(), 'v17-cas-ui-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    vi.stubEnv('O_AGENT_CAS_DIR', resolve(dataDir, 'cas'));
    const cas = workspaceCAS();
    const object = Buffer.from('snapshot');
    const hash = await cas.put(object);
    // CAS shards objects by the first two hash characters.
    const temp = resolve(cas.dir, hash.slice(0, 2), hash + '.' + randomUUID());
    await writeFile(temp, 'partial');
    const stale = new Date(0);
    await utimes(temp, stale, stale);

    const server = new HarnessServerApp({
      dataDir, runtimeId: 'cas', runtimeName: 'CAS', runtimeKind: 'local',
      masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
    });
    await server.init();
    onTestFinished(() => server.shutdown());
    const listener = createServer(getRequestListener(request => server.app.fetch(request)));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    onTestFinished(() => new Promise<void>((resolve, reject) =>
      listener.close(error => error ? reject(error) : resolve())));
    const addr = listener.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
    onTestFinished(() => browser.close());
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:' + addr.port });
    await page.addInitScript(() => localStorage.setItem('o_agent_onboarding_seen_v2', '1'));
    const section = page.getByRole('region', { name: '快照缓存与临时文件 (CAS)' });
    const button = section.getByRole('button', { name: '清理孤儿临时文件' });
    const value = (label: string) => section.locator('dl > div').filter({ hasText: label }).locator('dd').innerText();

    async function openPane(dark: boolean) {
      await page.locator('[data-oa-region="sidebar"]').getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '备份', exact: true }).click();
      await button.waitFor();
      expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(dark);
    }

    async function checkStats(hasTemp: boolean) {
      expect(await value('对象数量')).toBe('1');
      expect(await value('缓存体积')).toBe('8 B');
      expect(await value('孤儿临时文件')).toBe(hasTemp ? '1 个（7 B）' : '0 个（0 B）');
      expect(await button.isEnabled()).toBe(hasTemp);
      expect(await section.textContent()).not.toContain(String.fromCodePoint(183));
    }

    await page.goto('/');
    await openPane(false);
    await checkStats(true);
    await page.evaluate(() => localStorage.setItem('o_agent_theme', 'dark'));
    await page.reload();
    await openPane(true);
    await checkStats(true);

    const prune = page.waitForResponse('**/api/v2/ops/cas/prune-temps');
    const refresh = page.waitForResponse('**/api/v2/ops/cas-stats');
    await button.click();
    expect((await prune).request().postDataJSON()).toEqual({ minAgeMs: 60_000 });
    expect((await refresh).request().method()).toBe('GET');
    expect(await (await refresh).json()).toEqual({
      stats: { objectCount: 1, totalBytes: object.length, orphanTempCount: 0, orphanTempBytes: 0 },
    });
    await page.getByText('已清理 1 个孤儿临时文件，释放 7 B', { exact: true }).waitFor();
    await button.waitFor();
    await checkStats(false);
    await expect(readFile(temp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await workspaceCAS().get(hash)).toEqual(object);
    await page.reload();
    await openPane(true);
    await checkStats(false);
  });
});
