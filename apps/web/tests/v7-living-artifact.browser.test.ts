import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { expect, it, onTestFinished } from 'vitest';
import { HarnessServerApp } from '../../server/src/app.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('authenticates artifact actions and steers an active chat', async () => {
  const server = new HarnessServerApp({
    dataDir: ':memory:', runtimeId: 'v7', runtimeName: 'V7', runtimeKind: 'local',
    masterSecret: 'test', webDistDir: resolve('apps/web/dist'),
  });
  await server.init();
  const serve = getRequestListener(request => server.app.fetch(request));
  // Keep the model turn open until the second action reaches the steering queue.
  let release!: () => void;
  let started!: () => void;
  const modelRequested = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const listener = createServer(async (req, res) => {
    if (!req.url?.startsWith('/v1/')) return serve(req, res);
    req.resume();
    started();
    await gate;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"index":0,"delta":{"content":"received"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Missing port');
  const host = 'http://127.0.0.1:' + addr.port;
  const browser = await chromium.launch({ executablePath: process.env.HARNESS_BROWSER_PATH, chromiumSandbox: true });
  onTestFinished(async () => {
    release();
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
  const { session } = await post('/api/v2/sessions', { title: 'Living artifact' });
  const route = '/api/v2/sessions/' + session.id;
  const html = `<script>window.oaAction('automatic')</script>
    <button onclick="parent.postMessage({type:'oa_ui_artifact_action',nonce:'bad',label:'forged'}, '*')">Forge</button>
    <button onclick="window.oaAction('确认删除分支', { branches: ['old-a', 'old-b'] }); window.oaAction('duplicate')">Send</button>
    <button data-oa-action="刷新"><span>Refresh</span></button>`;
  server.store.saveMessage({
    id: 'card', sessionId: session.id, role: 'assistant', content: 'Review', createdAt: new Date().toISOString(),
    toolCalls: [{ id: 'render', name: 'render_ui', status: 'done', args: {},
      output: { ok: true, uiArtifact: { title: '分支', html, height: 180 } } }],
  });
  const chats: string[] = [];
  page.on('request', request => {
    if (request.url() === host + route + '/chat' && request.method() === 'POST') chats.push(request.postDataJSON().content);
  });
  await page.goto('/');
  await page.locator('[data-oa-region="sidebar"]').getByText(session.title, { exact: true }).click();
  const frame = page.locator('iframe[title="分支"]');
  expect(await frame.getAttribute('sandbox')).toBe('allow-scripts');
  const card = frame.contentFrame();
  const nonce = (await frame.getAttribute('srcdoc'))!.match(/const nonce = '([a-f0-9]+)'/)![1];
  await page.evaluate(nonce => {
    window.postMessage({ type: 'oa_ui_artifact_action', nonce, label: 'wrong source' }, '*');
  }, nonce);
  await page.evaluate(() => {
    window.addEventListener('message', event => {
      if (event.data?.label === 'forged') document.body.dataset.forged = 'received';
    });
  });
  await card.getByText('Forge').click();
  await page.locator('body[data-forged="received"]').waitFor();
  expect(chats).toEqual([]);

  await card.getByText('Send').click();
  await page.getByText('已回传 确认删除分支', { exact: true }).waitFor();
  const prompt = '[界面交互: 分支] 确认删除分支\n```json\n' +
    JSON.stringify({ branches: ['old-a', 'old-b'] }, null, 2) + '\n```';
  expect(chats).toEqual([prompt]);
  expect(server.store.listMessages(session.id).filter(m => m.role === 'user').map(m => m.content)).toEqual([prompt]);

  await modelRequested;
  await card.getByText('Refresh').click();
  await page.getByText('已回传 刷新', { exact: true }).waitFor();
  const { pendingSteering } = await (await page.request.get(route)).json();
  expect(pendingSteering).toMatchObject([{ content: '[界面交互: 分支] 刷新', mode: 'steer' }]);
  expect(chats).toEqual([prompt]);
  release();
});
