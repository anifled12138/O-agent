import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { getRequestListener } from '@hono/node-server';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { extractPdf, renderMarkdownTable } from '../src/plugins/pdf-extractor.js';
import { estimateTextTokens, isCoreTool } from '@harness/runtime';
import { MockModelClient } from '@harness/provider';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { Microkernel } from '@harness/kernel';
import { HarnessServerApp } from '../src/app.js';
import { CloudLinkClient } from '../src/cloud-link.js';
import { BrowserSessions, chromiumLaunchOptions } from '../src/plugins/browser.js';
import type { ChatSession } from '../src/store.js';

const token = 'browser-test-token';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length) await cleanup.pop()!();
});

async function serve(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return 'http://127.0.0.1:' + address.port;
}

async function harness(runtimeKind: 'cloud' | 'local') {
  const dir = await mkdtemp(join(tmpdir(), 'v4-browser-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const app = new HarnessServerApp({
    dataDir: dir, runtimeId: runtimeKind, runtimeName: runtimeKind, runtimeKind,
    masterSecret: 'browser-fixture', authToken: token,
  });
  cleanup.push(() => app.shutdown());
  await app.init();
  const server = createServer(getRequestListener(app.app.fetch));
  const base = await serve(server);
  const api = (path: string, body?: object) => fetch(base + '/api/v2/' + path, {
    headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  });
  const create = async (executionNodeId: string = runtimeKind) => {
    const res = await api('sessions', {executionNodeId, workspaceDir: join(dir, 'workspace')});
    const { session } = await res.json() as { session: ChatSession };
    expect(app.store.getSession(session.id)?.executionNodeId).toBe(executionNodeId);
    return session;
  };
  return { app, dir, server, base, api, create };
}

it('relays consent-scoped Chromium actions and interrupts the actual desktop request on socket loss', async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', '');
  let started = false, interrupted = false;
  const site = await serve(createServer((req, res) => {
    if (req.url === '/slow') {
      started = true;
      res.on('close', () => { interrupted = !res.writableEnded; });
      return;
    }
    if (req.url === '/attachment') {
      res.setHeader('content-disposition','attachment; filename="desktop.txt"');
      return res.end('desktop data');
    }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/download')
      return res.end('<a href="/attachment" download>save</a><script>document.querySelector("a").click()</script>');
    res.end('<h1>' + (req.url === '/next' ? 'Verified desktop' : 'Home') + '</h1>');
  }));
  const { app, server, base, dir, api, create } = await harness('cloud');
  const wss = new WebSocketServer({ server, path: '/ws/node' });
  wss.on('connection', ws => app.handleLocalNodeSocket(ws));
  cleanup.push(() => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  });
  const kernel = new Microkernel('desktop');
  const browser = new BrowserSessions(false);
  kernel.provideService(kernel.rootScope, 'browser.sessions', browser);
  cleanup.push(async () => { await browser.dispose(); await kernel.shutdown(); });
  const client = new CloudLinkClient({ enabled: true, cloudUrl: base, token:'wrong-token' }, () => ({
    ...app.getSelfNodeInfo(), nodeId: 'desktop', name: 'Desktop', kind: 'local',
  }), kernel, dir, undefined, { reconnectBaseMs: 10000 });
  cleanup.push(() => client.stop());
  client.start();
  await vi.waitFor(() => expect(client.getStatus()).toMatchObject({ state:'error', lastDisconnectedAt:expect.any(String) }));
  client.updateConfig({ enabled:true, cloudUrl:base, token });
  await vi.waitFor(() => expect(client.getStatus().state).toBe('connected'), {timeout: 5000});
  const { id } = await create('desktop');
  const call = (action: string, args = {}) => api('sessions/' + id + '/browser', { action, ...args });
  const url = site + '/next';
  expect((await call('open', { url: 'https://example.org' })).status).toBe(400);
  expect((await call('open', { url: site, origins: ['https://example.org'] })).status).toBe(400);
  expect(await (await call('open', { url: site })).json()).toMatchObject({ open: true, cloud: false });
  expect((await call('navigate', { url: 'https://example.org' })).status).toBe(400);
  expect(await (await call('navigate', { url })).json()).toMatchObject({ url });
  const frame = await (await call('screenshot')).json() as { image: string };
  const jpeg = Buffer.from(frame.image, 'base64');
  expect(jpeg.length).toBeGreaterThan(1000);
  expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([255,216,255]));
  expect(jpeg.subarray(-2)).toEqual(Buffer.from([255,217]));
  const verify = () => call('verify', { url, expected: ['Verified desktop'] }).then(r => r.json());
  expect(await verify()).toMatchObject({ passed: false });
  expect(await (await call('grant')).json()).toMatchObject({owner:'agent'});
  expect(await verify()).toMatchObject({ passed: true });
  expect(await (await api('browser/' + id + '/har')).json()).toMatchObject({
    log: { entries: expect.arrayContaining([expect.objectContaining({request:expect.objectContaining({url})})]) },
  });
  await app.pluginCenter.togglePlugin('core:browser', true);
  const cloudBrowser = app.kernel.getService<BrowserSessions>('browser.sessions')!;
  expect(await cloudBrowser.verify(id, url, ['Missing'])).toMatchObject({passed:false});
  expect(await cloudBrowser.verify(id, url, ['Verified desktop'])).toMatchObject({passed:true});
  expect(await (await call('close')).json()).toMatchObject({open:false});
  const other = await create('desktop');
  const otherPath = 'sessions/' + other.id;
  await api(otherPath + '/browser', {action:'open',url:site+'/download'});
  const desktopPath = await vi.waitFor(async () => {
    const result = await (await api('browser/'+other.id+'/downloads')).json() as {
      downloads: ReturnType<BrowserSessions['listDownloads']>;
    };
    expect(result.downloads[0]?.status).toBe('saved');
    return result.downloads[0].savedPath;
  }, {timeout:5000});
  expect(await readFile(desktopPath,'utf8')).toBe('desktop data');
  await fetch(base + '/api/v2/' + otherPath, {method:'DELETE',headers});
  expect(app.store.getSession(other.id)).toBeFalsy();
  await expect(stat(desktopPath)).rejects.toMatchObject({code:'ENOENT'});
  const session = app.store.getSession(id)!;
  const approvals: string[] = [];
  const model = new MockModelClient((_req,index) => ({
    content:'check', model:'mock', latencyMs:1, finishReason:index ? 'stop' : 'tool_calls',
    toolCalls:index ? [] : [{id:'agent-open',name:'browser_control',arguments:{action:'request_open',url}}],
    usage:{promptTokens:20,cachedPromptTokens:0,completionTokens:3,totalTokens:23},
  }));
  await runRealAgentTurn({
    session, userContent:'Check the desktop page', kernel:app.kernel, store:app.store, bootstrap:app.bootstrap,
    modelClient:model, hooks:app.runtimeHooks, approvalBroker:app.approvalBroker, signal:AbortSignal.timeout(15000),
    remoteToolExecutor:app['buildRemoteToolExecutor'](session),
    emit(event) {
      if (event.type === 'approval_required') {
        approvals.push(String(event.approval.args.url));
        app.approvalBroker.resolve(event.approval.id,'allow',id);
      }
    },
  });
  expect(approvals).toEqual([url]);
  expect(await verify()).toMatchObject({passed:true});
  await call('take');
  const pending = call('navigate', { url: site + '/slow' });
  await vi.waitFor(() => expect(started).toBe(true), {timeout:5000});
  const dropped = Date.now();
  for (const ws of wss.clients) ws.terminate();
  const res = await pending;
  expect(res.status).toBe(400);
  expect(await res.text()).toContain('断开');
  await vi.waitFor(() => expect(interrupted).toBe(true), {timeout: 3000});
  expect(Date.now() - dropped).toBeLessThan(4000);
});

it('exports authenticated HAR and verified attachment bytes, then removes the download on close', async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', '');
  const bytes = Buffer.from([0, 255, 92, 13, 10, 42, 41]);
  const site = await serve(createServer((req, res) => {
    if (req.url === '/file') {
      res.writeHead(200, { 'content-type':'application/octet-stream', 'content-disposition':'attachment; filename="proof.bin"' });
      return res.end(bytes);
    }
    if (req.url?.startsWith('/data')) {
      res.writeHead(201, {'content-type':'application/json; charset=utf-8', 'content-length': Buffer.byteLength('{"value":42}')});
      return res.end('{"value":42}');
    }
    res.setHeader('content-type','text/html');
    res.end(`<a href="/file" download>Download</a>
      <script>fetch('/data?secret=redacted').then(r=>r.json()).then(()=>document.querySelector('a').click())</script>`);
  }));
  const { app, api, create, base } = await harness('local');
  await app.pluginCenter.togglePlugin('core:browser', true);
  const { id } = await create();
  const panel = 'sessions/' + id + '/browser';
  const path = 'browser/' + id + '/';
  for (const name of ['har','downloads'])
    expect((await fetch(base + '/api/v2/' + path + name)).status).toBe(401);
  expect(await (await api(panel, {action:'open',url:site})).json()).toMatchObject({open:true});
  const saved = await vi.waitFor(async () => {
    const { downloads } = await (await api(path+'downloads')).json() as {
      downloads: ReturnType<BrowserSessions['listDownloads']>;
    };
    expect(downloads).toMatchObject([{ suggestedFilename:'proof.bin', url:site+'/file', bytes:bytes.length, status:'saved' }]);
    return downloads[0].savedPath;
  }, {timeout:5000});
  expect(await readFile(saved)).toEqual(bytes);
  const har = await (await api(path+'har')).json() as ReturnType<BrowserSessions['exportHar']>;
  expect(har.log).toMatchObject({version:'1.2',creator:{name:'O-Agent'}});
  const fetchEntry = har.log.entries.find(e => e.request.url === site + '/data');
  expect(fetchEntry).toMatchObject({
    request:{method:'GET'},response:{status:201,content:{mimeType:'application/json'}},
    resourceType:'fetch',failed:false, timings:{send:0},
  });
  expect(Date.parse(fetchEntry!.startedDateTime)).toBeGreaterThan(0);
  expect(fetchEntry!.time).toBeGreaterThanOrEqual(0);
  expect(fetchEntry!.response.bodySize).toBe(Buffer.byteLength('{"value":42}'));
  expect(JSON.stringify(har)).not.toContain('redacted');
  expect(await (await api(panel, {action:'close'})).json()).toMatchObject({open:false});
  await expect(stat(saved)).rejects.toMatchObject({code:'ENOENT'});
  expect((await api(path+'downloads')).status).toBe(409);
});

// Classic PDF with byte-accurate xref, nested page tree, shared font, and a
// /Contents array. Object order intentionally differs from page order.
function pdfFixture(first?: string, second?: string) {
  const binary = (s: string) => Buffer.from(s,'latin1');
  function stream(content: string, compress = false) {
    const data = compress ? deflateSync(binary(content)) : binary(content);
    return '<< /Length '+data.length+(compress?' /Filter [/FlateDecode]':'')+' >>\nstream\n'+data.toString('latin1')+'\nendstream';
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [6 0 R 3 0 R] /Count 2 /Resources << /Font << /F1 5 0 R >> >> /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>',
    stream(second ?? '', true),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Pages /Parent 2 0 R /Kids [7 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 6 0 R /Contents [8 0 R 9 0 R] >>',
    stream('q'),
    stream((first ?? '') + '\nQ'),
  ];
  let file = '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n';
  let xref = 'xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  objects.forEach((body,i) => {
    xref += String(file.length).padStart(10,'0')+' 00000 n \n';
    file += (i+1)+' 0 obj\n'+body+'\nendobj\n';
  });
  return binary(file+xref+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+file.length+'\n%%EOF\n');
}

const sample = pdfFixture(
  String.raw`BT /F1 12 Tf 72 700 Td 15 TL (Invoice \(A\) \101) Tj
    T* [(Ap) 30 <706c65> -225 (pie)] TJ (Name   Cost) ' 0 0 (Cake   15) " ET`,
  String.raw`BT /F1 12 Tf 72 700 Td 15 TL <FEFF4E2D6587> Tj
    T* (| Product | Qty |) Tj T* (| Tea | 2 |) Tj T* (| Coffee | 1 |) Tj
    T* (Notes) Tj T* (City\tCount) Tj T* (Paris\t9) Tj ET`,
);

it('decodes ordered pages, literal escapes, hex, all text operators and multi-column tables', () => {
  const result = extractPdf(sample);
  expect(result.pageCount).toBe(2);
  expect(result.truncated).toBe(false);
  expect(result.pages[0]).toEqual({pageNumber:1, text:'Invoice (A) A\nApple pie\nName   Cost\nCake   15',
    tables:[{headers:['Name','Cost'], rows:[['Cake','15']]}]});
  expect(result.pages[1].text).toContain('中文');
  expect(result.pages[1].tables).toEqual([
    {headers:['Product','Qty'],rows:[['Tea','2'],['Coffee','1']]},
    {headers:['City','Count'],rows:[['Paris','9']]},
  ]);
  expect(renderMarkdownTable(result.pages[1].tables[0])).toBe('| Product | Qty |\n| --- | --- |\n| Tea | 2 |\n| Coffee | 1 |');
  expect(extractPdf(sample,{page:2}).pages).toEqual(result.pages.slice(1));
  expect(extractPdf(sample,{startPage:1,endPage:1}).pages).toEqual(result.pages.slice(0,1));
  expect(() => extractPdf(sample,{page:1,startPage:1})).toThrow();
  expect(() => extractPdf(sample,{startPage:2,endPage:1})).toThrow();
  expect(() => extractPdf(sample,{page:3})).toThrow();
  expect(extractPdf(pdfFixture())).toMatchObject({scannedWarning:expect.stringMatching(/scanned.*OCR/i)});
  expect(extractPdf(pdfFixture('BT ('+'x'.repeat(16001)+') Tj ET'))).toMatchObject({truncated:true});
  const positioned = extractPdf(pdfFixture('BT 1 0 0 1 50 100 Tm (Part) Tj 1 0 0 1 150 100 Tm (Qty) Tj '+
    '1 0 0 1 50 80 Tm (Nut) Tj 1 0 0 1 150 80 Tm (4) Tj ET'));
  expect(positioned.pages[0].tables).toEqual([{headers:['Part','Qty'],rows:[['Nut','4']]}]);
});

it('uses Node-only extraction through both vision APIs without adding first-turn schemas', async () => {
  vi.stubEnv('O_AGENT_PDF_PYTHON','missing-pdf-python');
  const { app, api, create } = await harness('local');
  const { id, workspaceDir } = await create();
  await app.pluginCenter.togglePlugin('core:vision-bridge',true);
  await app.pluginCenter.togglePlugin('core:browser',true);
  const core = app.kernel.listActiveCapabilities().filter(isCoreTool);
  expect(core.map(t=>t.name)).toContain('tool_search');
  expect(core.length).toBeLessThanOrEqual(12);
  expect(estimateTextTokens(JSON.stringify(core.map(t=>({
    name:t.name,description:t.description,parameters:t.inputSchema,
  }))))).toBeLessThanOrEqual(2000);
  const path = 'invoice.pdf';
  await writeFile(join(workspaceDir,path),sample);
  const post = (args:object) => api('sessions/'+id+'/vision/pdf',{path,...args});
  expect(await (await post({startPage:2,endPage:2})).json()).toMatchObject({
    pageCount:2, pages:[{pageNumber:2,text:expect.stringContaining('Coffee')}],
    markdownTables:expect.arrayContaining([expect.stringContaining('| Paris | 9 |')]),
  });
  expect((await post({page:0})).status).toBe(400);
  expect((await post({path:'../invoice.pdf'})).status).toBe(400);
  expect((await post({startPage:1,endPage:2,render:true})).status).toBe(400);
  const lease = app.kernel.acquireLease();
  try {
    const result = await lease.invoke('read_pdf',{path},{workspaceDir,sessionId:id,taskId:id,
      nodeId:'local',runtimeId:'local',toolCallId:'pdf'});
    expect(result.output).toMatchObject(extractPdf(sample));
    await writeFile(join(workspaceDir,path),pdfFixture());
    expect(await (await post({})).json()).toMatchObject({scannedWarning:expect.stringContaining('OCR')});
  } finally { await lease.release(); }
});

it('extracts a real Chromium subset font using its embedded ToUnicode map', async () => {
  const browser = await chromium.launch(chromiumLaunchOptions(chromium.executablePath()));
  try {
    const page = await browser.newPage();
    await page.setContent('<h1>Invoice</h1><p>Apple</p>');
    const result = extractPdf(await page.pdf());
    expect(result.pages[0].text).toContain('Invoice');
    expect(result.pages[0].text).toContain('Apple');
  } finally { await browser.close(); }
});
