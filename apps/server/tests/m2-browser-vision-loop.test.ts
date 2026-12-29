import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VerificationReport } from '@harness/protocol';
import { createModelClient } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { browserCheckId, normalizeBrowserCheck } from '../src/plugins/acceptance-contract.js';
import { type BrowserSessions, chromiumLaunchOptions } from '../src/plugins/browser.js';
import type { OcrSettings } from '../src/plugins/vision-bridge.js';
import type { VisionTurn } from '../src/plugins/vision-model.js';

const servers: Server[] = [];
let dataDir: string;
let app: HarnessServerApp;

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP port');
  return 'http://127.0.0.1:' + address.port;
}

async function startApp() {
  app = new HarnessServerApp({dataDir, runtimeKind:'local', runtimeId:'m2', runtimeName:'test', masterSecret:'test'});
  await app.init();
}

beforeEach(async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', '');
  dataDir = await mkdtemp(join(tmpdir(), 'm2-browser-'));
  await startApp();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  try {
    await app.shutdown();
  } finally {
    await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    })));
    await rm(dataDir, {recursive:true, force:true, maxRetries:5});
  }
});

it('only disables sandboxing for the exact operator opt-out', () => {
  for (const value of [undefined, '0', 'true', '1']) {
    vi.stubEnv('HARNESS_BROWSER_NO_SANDBOX', value);
    const options = chromiumLaunchOptions(chromium.executablePath());
    expect(options.chromiumSandbox).toBe(value !== '1');
    expect(options.args).not.toContain('--no-sandbox');
  }
});

it('persists strict checks, rejects invalid flags and prevents agents weakening them', async () => {
  const check = {url:'http://127.0.0.1:5173/', expected:['Ready'], noConsoleErrors:true, noFailedRequests:true};
  const manager = app.acceptanceContract;
  manager.upsertContract('s', {browserCheck:check});
  for (const key of ['noConsoleErrors','noFailedRequests'] as const) {
    expect(() => normalizeBrowserCheck({...check, [key]:'true'})).toThrow(key);
    expect(() => manager.proposeBrowserCheck('s', {...check, [key]:false})).toThrow(/放宽/);
  }
  const proposal = manager.proposeBrowserCheck('s', {url:check.url, expected:['Ready','Done']});
  manager.upsertContract('s', {browserCheck:proposal});
  await app.shutdown();
  await startApp();
  expect(app.acceptanceContract.getContract('s')?.browserCheck).toEqual({
    ...check, expected:['Ready','Done'], requireVisible:true,
  });
});

const broken = '<h1>Order Total: $0.00</h1><script>console.error("bad subtotal");throw Error("pricing crashed")</script>';
const repaired = '<h1>Order Total: $42.00</h1>';
const expected = ['Order Total: $42.00'];

async function fixture(html:string) {
  const response = await app.app.request('/api/v2/sessions', {method:'POST'});
  const {session:{id}} = await response.json() as {session:{id:string}};
  const session = app.store.getSession(id)!;
  const file = join(session.workspaceDir, 'index.html');
  await writeFile(file, html);
  const url = await serve((_, res) => {
    res.setHeader('Content-Type','text/html');
    res.end(readFileSync(file));
  });
  await app.pluginCenter.togglePlugin('core:browser', true);
  const browser = app.kernel.getService<BrowserSessions>('browser.sessions')!;
  return {session, id, file, url, browser};
}

// A local OpenAI-compatible endpoint drives the production provider and linear runtime.
// Only a verification message containing both failures can trigger the edit.
async function runTurn({session, url, id}:Awaited<ReturnType<typeof fixture>>) {
  const prompts:string[] = [], actions:string[] = [], reports:VerificationReport[] = [], errors:string[] = [];
  const baseUrl = await serve(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const last = JSON.parse(body).messages.at(-1);
    const prompt = String(last.content);
    prompts.push(prompt);
    const call = (name:string, args:Record<string,unknown>) => {
      actions.push(String(args.action ?? name));
      return [{id:'call'+actions.length, type:'function', function:{name, arguments:JSON.stringify(args)}}];
    };
    const tool_calls = !actions.length
      ? call('browser_control', {action:'request_open', url, shareImage:true, reason:'Check the total'})
      : last.role === 'user' && prompt.startsWith('[独立验证反馈]') &&
        prompt.includes(expected[0]) && prompt.includes('bad subtotal')
        ? call('edit_file', {path:'index.html', target:broken, replacement:repaired})
        : actions.at(-1) === 'edit_file' ? call('browser_control', {action:'reload'}) : [];
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({choices:[{finish_reason:tool_calls.length ? 'tool_calls' : 'stop',
      message:{role:'assistant', content:'Check the order', tool_calls}}]}));
  });
  const modelClient = createModelClient({id:'planner', name:'planner', model:'planner', kind:'openai-compatible',
    contextWindow:128000, supportsVision:false, baseUrl});
  const approvals:string[] = [];
  const result = await runRealAgentTurn({
    session, userContent:'Check the order', modelClient, kernel:app.kernel, bootstrap:app.bootstrap,
    store:app.store, toolManager:app.toolManager, branchManager:app.branchManager, asyncCoordinator:app.asyncCoordinator,
    scheduler:app.scheduler, approvalBroker:app.approvalBroker, hooks:app.runtimeHooks, signal:AbortSignal.timeout(45000),
    emit(event) {
      if (event.type === 'approval_required') {
        approvals.push(String(event.approval.args.action ?? event.approval.toolName));
        app.approvalBroker.resolve(event.approval.id,'allow',id);
      }
      if (event.type === 'verification_completed') reports.push(event.report);
      if (event.type === 'tool_result' && event.tool.error) errors.push(event.tool.error);
    },
  });
  expect(errors).toEqual([]);
  expect(approvals).toContain('request_open');
  return {result, reports, actions, prompts};
}

describe('M2 real Chromium', () => {
  let missingChromium = false;
  beforeAll(async () => {
    const options = chromiumLaunchOptions(chromium.executablePath());
    if (options.executablePath || options.channel) return;
    // Headless-shell-only installations do not have chromium.executablePath().
    try {
      const browser = await chromium.launch(options);
      await browser.close();
    } catch (error) {
      if (!String(error).includes("Executable doesn't exist")) throw error;
      missingChromium = true;
    }
  });
  beforeEach(context => {
    if (missingChromium) context.skip('No Chromium installation');
  });

  it('feeds missing text and runtime errors back through VerificationGate, edits the file and verifies a fresh reload', async () => {
    const site = await fixture(broken);
    const {browser, id, url, file} = site;
    const contract = app.acceptanceContract.upsertContract(id, {goal:'Repair pricing',
      browserCheck:{url, expected, noConsoleErrors:true}});
    const {result, reports, actions} = await runTurn(site);
    expect(actions).toEqual(['request_open','edit_file','reload']);
    expect(reports.map(report => report.status)).toEqual(['failed','passed']);
    const checks = reports.map(report => report.checks.find(c => c.id === browserCheckId(contract.browserCheck!)));
    expect(checks[0]).toMatchObject({passed:false, summary:expect.stringContaining(expected[0]),
      details:expect.stringContaining('bad subtotal')});
    expect(checks[0]?.details).toContain('pricing crashed');
    expect(checks[1]?.passed).toBe(true);
    expect(await readFile(file,'utf8')).toBe(repaired);
    expect(await browser.run(id,{action:'inspect'},true)).toMatchObject({
      text:expected[0], errors:[], consoleErrors:[], failedRequests:[],
    });
    expect(result.run?.status).toBe('completed');
    expect(app.store.runtime.getRun(result.run!.id)?.status).toBe('completed');
    expect(app.acceptanceContract.getContract(id)?.status).toBe('satisfied');
  }, 60000);

  it('binds the enabled standalone endpoint on request_open and falls back to local OCR on provider failure', async () => {
    const site = await fixture('<h1 style="font:60px Arial">Order Total</h1>');
    const {browser,id} = site;
    const frames:Buffer[] = [];
    const baseUrl = await serve(async (req,res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const image = JSON.parse(body).messages.at(-1).content.find((part:{type:string}) => part.type === 'image_url');
      const jpeg = Buffer.from(image.image_url.url.split(',')[1],'base64');
      frames.push(jpeg);
      res.setHeader('Content-Type','application/json');
      if (frames.length > 1) {
        res.writeHead(400).end(JSON.stringify({error:'Vision unavailable'}));
        return;
      }
      const marker = jpeg.indexOf(Buffer.from([0xff,0xc0]));
      const content = 'JPEG viewport ' + jpeg.readUInt16BE(marker+7) + 'x' + jpeg.readUInt16BE(marker+5);
      res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content}}]}));
    });
    const provider = {id:'eyes', name:'eyes', model:'vision', kind:'openai-compatible', baseUrl,
      models:[{id:'vision', enabled:true, supportsVision:true, contextWindow:8192}]};
    const response = await app.app.request('/api/v2/providers', {method:'POST',
      headers:{'content-type':'application/json'}, body:JSON.stringify(provider)});
    expect(response.status).toBe(200);
    app.pluginCenter.visionModels!.save({providerId:'eyes',model:'vision'});
    await app.pluginCenter.togglePlugin('core:vision-model',true);
    const {result,prompts} = await runTurn(site);
    expect(result.run?.status).toBe('completed');
    expect(prompts.at(-1)).toContain('JPEG viewport 1024x720');
    expect(frames).toHaveLength(1);
    const turn = app.kernel.getService<()=>VisionTurn>('vision.model')!;
    const engines = app.kernel.getService<OcrSettings>('vision.settings')!.settings().availableEngines;
    await app.pluginCenter.togglePlugin('core:vision-bridge',true);
    const ocr = app.kernel.getService<(bytes:Buffer, signal?:AbortSignal)=>Promise<string>>('vision.bytes')!;
    let ocrInput:Buffer | undefined;
    const fallback = await browser.observation(id,false,(bytes,signal) => {
      ocrInput = bytes;
      return ocr(bytes,signal);
    },undefined,turn());
    expect(frames).toHaveLength(2);
    expect(ocrInput?.equals(frames[1])).toBe(true);
    if (engines.includes('windows_ocr') || engines.includes('tesseract')) {
      expect(fallback?.content).toContain('截图 OCR');
      expect(fallback?.content.replace(/\s/g,'')).toMatch(/OrderTotal/i);
    } else if (engines.length === 1) {
      expect(fallback?.content).toContain('不可用');
    }
    const unavailable = await browser.observation(id,false,undefined,undefined,turn());
    expect(unavailable?.content).toContain('不可用');
    expect(frames).toHaveLength(3);
    await browser.run(id,{action:'take'});
    expect(await browser.observation(id,false,ocr,undefined,turn())).toBeUndefined();
    expect(frames).toHaveLength(3);
  }, 60000);

  it('isolates active-tab diagnostics, enforces origin grants and restores then wipes localStorage', async () => {
    let deniedHits = 0;
    const denied = await serve((_,res) => {
      deniedHits++;
      res.end('Denied');
    });
    const second = await serve((req,res) => {
      if (req.url === '/redirect') return res.writeHead(302,{location:denied}).end();
      if (req.url?.startsWith('/unavailable')) return res.writeHead(503).end();
      res.setHeader('Content-Type','text/html');
      res.end(req.url?.startsWith('/clean') ? '<h1>Ready</h1>' : `
        <h1>Ready</h1>
        <script>
          console.error('second tab only');
          new WebSocket('${denied.replace('http:', 'ws:')}/blocked');
        </script>
        <script src="/unavailable?secret=redacted"></script>`);
    });
    const {url,id} = await fixture(`<h1>First</h1><script>
      document.title = localStorage.getItem('order') || 'Fresh';
      localStorage.setItem('order','Saved order');
    </script>`);
    const service = () => app.kernel.getService<BrowserSessions>('browser.sessions')!;
    const open = () => service().run(id,{action:'open',url,origins:[second],profileMode:'persistent'});
    const control = (action:string,args={}) => service().run(id,{action,...args},true);
    const strict = {noConsoleErrors:true,noFailedRequests:true};
    expect(await open()).toMatchObject({title:'Fresh',profile:{mode:'persistent'}});
    await service().run(id,{action:'grant'});
    await expect(control('new_tab',{url:denied})).rejects.toThrow(/跨站/);
    expect(await control('new_tab',{url:second})).toMatchObject({
      text:'Ready',tabs:[{id:1,active:false},{id:2,active:true}],
    });
    const verify = (target:string, options = {}) => service().verify(id,target,['Ready'],undefined,options);
    expect((await verify(second)).passed).toBe(true);
    expect(await verify(second,{noConsoleErrors:true})).toMatchObject({
      passed:false, details:expect.stringContaining('second tab only'),
    });
    const network = await verify(second,{noFailedRequests:true});
    expect(network).toMatchObject({passed:false, details:expect.stringContaining('503 /unavailable')});
    expect(network.details).toContain('WebSocket blocked');
    expect(network.details).not.toContain('redacted');
    expect(await control('switch_tab',{tabId:1})).toMatchObject({text:'First',consoleErrors:[],failedRequests:[]});
    expect((await service().verify(id,url,['First'],undefined,strict)).passed).toBe(true);
    await control('reload');
    await control('switch_tab',{tabId:2});
    expect((await verify(second,strict)).passed).toBe(false);
    expect(await control('navigate',{url:second+'/clean/?order=42'})).toMatchObject({
      text:'Ready',errors:[],consoleErrors:[],failedRequests:[],
    });
    expect((await verify(second+'/clean?order=42',strict)).passed).toBe(true);
    for (const mismatch of [url+'/clean?order=42', second+'/clean?order=0', second+'/clean//?order=42']) {
      expect((await verify(mismatch)).passed).toBe(false);
    }
    expect(await control('close_tab',{tabId:2})).toMatchObject({text:'First',tabs:[{id:1,active:true}]});
    await expect(control('new_tab',{url:second+'/redirect'})).rejects.toThrow();
    expect(await control('inspect')).toMatchObject({text:'First',tabs:[{id:1,active:true}],errors:[]});
    expect(deniedHits).toBe(0);
    await service().close(id);
    await app.shutdown();
    await startApp();
    expect(await open()).toMatchObject({title:'Saved order',profile:{hasStoredData:true}});
    expect(await service().run(id,{action:'clear_profile'})).toMatchObject({open:false,profile:{hasStoredData:false}});
    expect(await open()).toMatchObject({title:'Fresh',profile:{hasStoredData:false}});
  }, 60000);
});
