import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { allowedTarget, BrowserSessions } from '../src/plugins/browser.js';
import { HarnessServerApp } from '../src/app.js';

it('requires explicit cloud targets and blocks non-web URLs', () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS','https://example.org');
  try {
    expect(allowedTarget('https://example.org/test',true).pathname).toBe('/test');
    expect(() => allowedTarget('http://localhost:3000',true)).toThrow();
    expect(() => allowedTarget('file:///tmp/x',false)).toThrow();
    expect(() => allowedTarget('https://example.org.invalid',true)).toThrow();
  } finally { vi.unstubAllEnvs(); }
});

it('mounts on demand and rejects unauthenticated cloud operation', async () => {
  const app = new HarnessServerApp({dataDir:':memory:',runtimeId:'browser',runtimeKind:'cloud',runtimeName:'test',masterSecret:'test'});
  await app.init();
  try {
    const res = await app.app.request('/api/v2/sessions',{method:'POST'});
    const { session } = await res.json() as {session:{id:string}};
    const frame = () => app.app.request('/api/v2/sessions/'+session.id+'/browser',{
      method:'POST',headers:{'content-type':'application/json'},body:'{"action":"frame"}',
    });
    expect(await (await frame()).json()).toMatchObject({enabled:false});
    await app.pluginCenter.togglePlugin('core:browser',true);
    expect(app.kernel.getService('browser.sessions')).toBeDefined();
    expect((await frame()).status).toBe(403);
    await app.pluginCenter.togglePlugin('core:browser',false);
    expect(app.kernel.getService('browser.sessions')).toBeUndefined();
  } finally { await app.shutdown(); }
});

it.runIf(process.env.HARNESS_BROWSER_E2E === '1')('controls an isolated Chromium page with explicit handoff and cleanup', async () => {
  const server = createServer((_req,res) => {
    res.setHeader('Content-Type','text/html');
    res.end('<input placeholder="name"><button onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">Save</button><p>Ready</p>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('missing port');
  const url = 'http://127.0.0.1:' + addr.port;
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', url);
  const service = new BrowserSessions(true);
  const run = (action:string, data = {}, agent = true) => service.run('a',{action,...data},agent);
  try {
    const frame = await run('open',{url},false);
    expect(frame).toMatchObject({open:true,owner:'human',image:expect.stringMatching(/^\/9j/)});
    await expect(run('inspect')).rejects.toThrow(/接管/);
    await expect(run('grant')).rejects.toThrow();
    const auxiliary = {selected:{endpoint:'p',label:'v',providerId:'p',model:'v'},
      describe:vi.fn(async (_bytes:Buffer)=>'screen description'),read:async()=>''};
    await run('grant',{shareImage:true},false);
    expect(await service.observation('a',false,undefined,undefined,auxiliary)).toBeUndefined();
    expect(auxiliary.describe).not.toHaveBeenCalled();
    await run('take',{},false);
    await run('grant',{shareImage:true,visionId:'p'},false);
    expect((await service.observation('a',false,undefined,undefined,auxiliary))?.content).toContain('screen description');
    expect(auxiliary.describe.mock.calls[0][0].length).toBeGreaterThan(100);
    let started!: () => void;
    const ready = new Promise<void>(resolve=>{ started=resolve; });
    const delayed = service.observation('a',false,undefined,undefined,{
      ...auxiliary,describe:async (_bytes,signal)=>{
        started();
        await new Promise<void>(resolve=>signal!.addEventListener('abort',()=>resolve(),{once:true}));
        return 'discard after takeover';
      },
    });
    await ready;
    await run('take',{},false);
    expect(await delayed).toBeUndefined();
    await run('grant',{},false);
    await expect(service.run('b',{action:'inspect'},true)).rejects.toThrow();
    await expect(run('navigate',{url:'https://example.org'})).rejects.toThrow(/跨站/);
    const info = await run('inspect');
    if (!('controls' in info)) throw Error('missing controls');
    expect(info.controls).toHaveLength(2);
    await run('click',info.controls[0]);
    await run('type',{text:'TEST123'});
    await run('click',info.controls[1]);
    expect(await run('inspect')).toMatchObject({text:expect.stringContaining('TEST123')});
    await run('take',{},false);
    await expect(run('type',{text:'blocked'})).rejects.toThrow(/接管/);
    await service.close('a');
    expect(await run('frame',{},false)).toMatchObject({open:false});
  } finally { await service.dispose(); server.close(); vi.unstubAllEnvs(); }
},30000);
