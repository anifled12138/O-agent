import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium, type Locator } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

async function checkPill(pill: Locator) {
  await pill.waitFor();
  const layout = await pill.evaluate(el => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const dark = document.documentElement.classList.contains('dark');
    // Resolve theme tokens through Edge so both sides use the same color serialization.
    const reference = document.createElement('span');
    reference.hidden = true;
    reference.style.color = dark ? 'var(--color-zinc-300)' : 'var(--color-zinc-600)';
    reference.style.backgroundColor = dark ? 'var(--color-zinc-800)' : 'var(--color-zinc-100)';
    document.body.append(reference);
    const { color: expectedForeground, backgroundColor: expectedBackground } = getComputedStyle(reference);
    reference.remove();
    const siblings = [...el.parentElement!.children].filter(node => node !== el);
    return {
      fits: el.scrollWidth <= el.clientWidth && box.left >= 0 && box.right <= innerWidth,
      overlaps: siblings.some(node => {
        const other = node.getBoundingClientRect();
        return box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
      }),
      foreground: style.color,
      background: style.backgroundColor,
      expectedForeground,
      expectedBackground,
    };
  });
  expect(layout.fits).toBe(true);
  expect(layout.overlaps).toBe(false);
  expect(layout.foreground).toBe(layout.expectedForeground);
  expect(layout.background).toBe(layout.expectedBackground);
  return layout;
}

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('keeps model routing and write protection visible with results folded', async () => {
  const server = new HarnessServerApp({
    dataDir: ':memory:', runtimeId: 'v8', runtimeName: 'V8', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  const serve = getRequestListener(request => server.app.fetch(request));
  const started = Promise.withResolvers<void>();
  const attempt = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let first = true;
  const listener = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/')) return serve(req, res);
    req.resume();
    const write = first;
    first = false;
    started.resolve();
    await (write ? attempt.promise : finish.promise);
    const delta = write ? { tool_calls: [{ index: 0, id: 'write', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: 'guard.txt', content: 'blocked' }) },
    }] } : { content: '已停止编辑' };
    const chunk = { choices: [{ index: 0, delta, finish_reason: write ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const host = 'http://127.0.0.1:' + addr.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(async () => {
    attempt.resolve();
    finish.resolve();
    await browser.close();
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await server.shutdown();
  });
  const page = await browser.newPage({ baseURL: host, viewport: { width: 1440, height: 1000 } });
  const post = async (route: string, data: object) =>
    (await page.request.post(route, { data, failOnStatusCode: true })).json();
  await post('/api/v2/providers', {
    id: 'demo', kind: 'openai', name: 'demo', baseUrl: host + '/v1', apiKey: 'fake',
    model: 'demo', models: [{ id: 'demo', enabled: true }],
  });
  const { session } = await post('/api/v2/sessions', { title: 'Review files' });
  server.store.saveMessage({
    id: 'research', sessionId: session.id, role: 'assistant', content: '已调研', createdAt: new Date().toISOString(),
    toolCalls: [{ id: 'scout', name: 'spawn_subagent', status: 'done', args: { role: 'scout', task: 'Inspect' },
      output: { async: true, taskId: 'scout-task', routing: { model: 'demo-mini', selectedModel: 'demo-mini',
        routingReason: 'fast_tier_auto', selectedTier: 'fast', parentModel: 'demo' } } }],
  });
  const openSession = () => page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
  await page.goto('/');
  await openSession();
  const model = page.getByText('快速模型 demo-mini', { exact: true });
  const light = await checkPill(model);
  const group = page.getByRole('button', { name: /已执行.*快速模型/ });
  expect(await group.getAttribute('aria-expanded')).toBe('false');
  await group.click();
  const row = page.getByRole('button', { name: /派生.*快速模型/ });
  expect(await row.getAttribute('aria-expanded')).toBe('false');
  await checkPill(model);
  expect(await page.getByText(/scout-task/).count()).toBe(0);
  await row.click();
  await page.getByText(/scout-task/).waitFor();

  await page.evaluate(() => localStorage.setItem('o_agent_theme', 'dark'));
  await page.reload();
  await openSession();
  await page.setViewportSize({ width: 960, height: 800 });
  const dark = await checkPill(model);
  expect(dark.background).not.toBe(light.background);
  const composer = page.locator('textarea[placeholder^="输入任务"]');
  await composer.fill('写入 guard.txt');
  await composer.press('Enter');
  await started.promise;
  const guard = page.getByText('只读保护中', { exact: true });
  expect(await guard.count()).toBe(0);
  const steering = page.locator('textarea[placeholder^="输入补充说明"]');
  await steering.fill('别再改文件');
  await steering.press('Enter');
  await checkPill(guard);
  attempt.resolve();
  const live = page.getByRole('button', { name: /已执行.*只读保护中/ });
  expect(await live.getAttribute('aria-expanded')).toBe('false');
  await live.click();
  const blocked = page.getByRole('button', { name: /写入文件.*已拦截写入/ });
  expect(await blocked.getAttribute('aria-expanded')).toBe('false');
  await checkPill(blocked.getByText('已拦截写入'));
  await checkPill(guard);
  expect(await page.locator('body').innerText()).not.toContain(String.fromCharCode(0xb7));
  finish.resolve();
  await composer.waitFor();
  expect(await guard.count()).toBe(0);
  await page.reload();
  await openSession();
  await checkPill(page.getByText('已拦截写入', { exact: true }));
  expect(await guard.count()).toBe(0);
  expect(server.store.listMessages(session.id).flatMap(m => m.toolCalls).find(t => t.name === 'write_file')?.output)
    .toMatchObject({ forbidWriteConstraint: '别再改文件', failureClass: 'permission_denied' });
});
