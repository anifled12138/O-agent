import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { BrowserSessions } from '../src/plugins/browser.js';

async function listen(server:Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  if (!address || typeof address==='string') throw Error('Missing port');
  return 'http://127.0.0.1:'+address.port;
}
const browserTest = it.runIf(process.env.HARNESS_BROWSER_E2E==='1');

browserTest('permits HMR sockets only for granted origins and uses document-scoped accessible refs',async()=>{
  const denied = createServer();
  const deniedUrl = await listen(denied);
  const attempts = vi.fn();
  denied.on('upgrade',attempts);
  const server = createServer((req,res)=>{
    if (req.url?.startsWith('/bad')) { res.writeHead(503); res.end(); return; }
    res.setHeader('Content-Type','text/html');
    res.end(`
      <label>City<input></label>
      <select aria-label="Size"><option value="a">A</option><option value="b">B</option></select>
      <button onclick="document.querySelector('p').textContent=document.querySelector('input').value+document.querySelector('select').value">Save</button>
      <p></p><b hidden>Hidden</b><output></output>
      <script>
        const ws = new WebSocket('ws://'+location.host+'/hmr','vite-hmr');
        ws.onmessage = e=>document.querySelector('output').textContent=e.data;
        new WebSocket('${deniedUrl.replace('http','ws')}/private');
        fetch('/bad?token=redacted');
        fetch('${deniedUrl}/resource?token=redacted').catch(()=>{});
        for (let i=0;i<12;i++) console.error('failure '+i);
      </script>`);
  });
  const ws = new WebSocketServer({server});
  ws.on('connection',socket=>socket.send('Connected'));
  const service = new BrowserSessions(false);
  const run = (action:string,data={})=>service.run('a',{action,...data},true);
  try {
    await service.run('a',{action:'open',url:await listen(server)});
    await service.run('a',{action:'grant'});
    await run('wait_for_text',{text:'Connected'});
    const info = await run('inspect');
    if (!('controls' in info)) throw Error('No controls');
    expect(attempts).not.toHaveBeenCalled();
    expect(info.consoleErrors).toEqual(expect.arrayContaining([expect.stringContaining('failure 0'),expect.stringContaining('failure 11')]));
    expect(info.failedRequests).toEqual(expect.arrayContaining([expect.stringContaining('503 /bad'),
      expect.stringContaining('/resource'),expect.stringContaining('WebSocket blocked')]));
    expect(info.failedRequests.join(' ')).not.toContain('redacted');
    const [input,select,button] = info.controls;
    expect(input).toMatchObject({label:'City',role:'textbox',tag:'INPUT'});
    expect(select.options).toContainEqual({label:'B',value:'b'});
    await run('assert_visible',{ref:input.ref});
    const longText = 'Test'.repeat(600);
    await run('fill_ref',{ref:input.ref,text:longText});
    await run('select_ref',{ref:select.ref,value:'b'});
    await run('click_ref',{ref:button.ref});
    await run('assert_visible',{text:longText+'b'});
    await expect(run('assert_visible',{text:'Hidden'})).rejects.toThrow(/缺少/);
    await run('reload');
    await expect(run('click_ref',{ref:button.ref})).rejects.toThrow(/失效/);
    await expect(run('wait_for_text',{text:'Hidden',timeoutMs:150})).rejects.toThrow(/缺少/);
    const pending = run('wait_for_text',{text:'Hidden',timeoutMs:10000});
    const revoked = expect(pending).rejects.toThrow();
    await service.run('a',{action:'take'});
    await revoked;
  } finally {
    await service.dispose();
    for (const client of ws.clients) client.terminate();
    ws.close(); denied.close(); server.close();
  }
},30000);

browserTest('restores a persistent session only for its origin set and clears it across restart',async()=>{
  const dataDir = await mkdtemp(join(tmpdir(),'test-profile-'));
  const fixture = createServer((_,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(`<script>
      document.title = localStorage.test==='login' && document.cookie.includes('fixture=yes')?'Known':'Fresh';
      localStorage.test='login';document.cookie='fixture=yes; SameSite=Strict';
    </script>`);
  });
  const url = await listen(fixture);
  const create = ()=>new BrowserSessions(false,{dataDir,authenticated:false,requireVisible:()=>true});
  let service = create();
  const open = (id:string,profileMode='persistent',origins:string[]=[])=>service.run(id,{action:'open',url,profileMode,origins});
  try {
    expect(await open('a')).toMatchObject({title:'Fresh',profile:{mode:'persistent'}});
    await service.dispose();
    service=create();
    expect(await open('a','ephemeral')).toMatchObject({title:'Fresh',profile:{mode:'ephemeral',hasStoredData:true}});
    await service.close('a');
    expect(await open('b')).toMatchObject({title:'Fresh'});
    await service.close('b');
    expect(await open('a','persistent',['http://localhost:3100'])).toMatchObject({title:'Fresh'});
    await service.close('a');
    expect(await open('a')).toMatchObject({title:'Known'});
    await expect(service.run('a',{action:'clear_profile'},true)).rejects.toThrow(/仅供用户/);
    expect(await service.run('a',{action:'clear_profile'})).toMatchObject({open:false,profile:{hasStoredData:false}});
    expect(await open('a')).toMatchObject({title:'Fresh'});
    await service.close('a');
    await expect(service.run('a',{action:'open',url:url+'/invalid',origins:['file:///tmp']})).rejects.toThrow();
    expect(await service.run('a',{action:'status'})).toMatchObject({open:false});
  } finally {
    await service.dispose();
    fixture.close();
    await rm(dataDir,{recursive:true,force:true});
  }
},40000);
