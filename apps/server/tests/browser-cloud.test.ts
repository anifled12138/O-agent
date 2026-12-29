import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { getRequestListener } from '@hono/node-server';
import { it, expect, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

async function listen(server:Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr = server.address();
  if (!addr || typeof addr==='string') throw Error('No port');
  return 'http://127.0.0.1:'+addr.port;
}

it.runIf(process.env.HARNESS_BROWSER_E2E === '1')('serves an authenticated remote client with origin-scoped tabs and screenshots',async()=>{
  const authToken = randomUUID();
  const app = new HarnessServerApp({dataDir:':memory:',runtimeKind:'cloud',runtimeId:'cloud-test',
    runtimeName:'Cloud test',masterSecret:randomUUID(),authToken});
  await app.init();
  const api = createServer(getRequestListener(app.app.fetch));
  const seen:string[]=[];
  const resource = createServer((req,res)=>{
    seen.push(req.url!);
    if (req.url==='/script.js') {
      res.setHeader('Content-Type','application/javascript');
      res.end('document.title="Resource loaded";let n=0;setInterval(()=>document.body.style.background="hsl("+(n+=30)+" 90% 50%)",120)');
    } else {
      res.setHeader('Content-Type','text/html');
      res.end('<title>Second</title><b>Second tab</b>');
    }
  });
  const second = await listen(resource);
  const firstPage = createServer((_,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end('<title>First</title><p>First tab</p><script src="'+second+'/script.js"></script>');
  });
  try {
    const first = await listen(firstPage);
    const host = await listen(api);
    vi.stubEnv('HARNESS_BROWSER_ORIGINS',first+','+second);
    const post = async(path:string, body:unknown) => fetch(host+'/api/v2/'+path,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+authToken},
      body:JSON.stringify(body),
    });
    const {session} = await (await post('sessions',{})).json() as {session:{id:string}};
    const path='sessions/'+session.id+'/browser';
    expect((await fetch(host+'/api/v2/'+path,{method:'POST'})).status).toBe(401);
    expect((await post('plugins/core:browser/toggle',{enabled:true})).status).toBe(200);
    async function command(action:string, data:Record<string,unknown>={}) {
      const response = await post(path,{action,...data});
      const result = await response.json() as {error?:string;image?:string};
      if (!response.ok) throw Error(result.error);
      return result;
    }
    await expect(command('open',{url:first,origins:['https://unlisted.invalid']})).rejects.toThrow(/未授权/);
    const initial = await command('open',{url:first});
    expect(initial).toMatchObject({open:true,cloud:true,title:'First',image:expect.stringMatching(/^\/9j/)});
    expect(seen).not.toContain('/script.js');
    await expect(command('new_tab',{url:second})).rejects.toThrow(/跨站/);
    await command('close');
    expect(await command('open',{url:first,origins:[second]})).toMatchObject({title:'Resource loaded'});
    expect(seen).toContain('/script.js');
    expect(await command('status')).not.toHaveProperty('image');
    await expect(command('live',{tabId:2})).rejects.toThrow(/活动标签/);
    const live = await fetch(host+'/api/v2/'+path,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+authToken},
      body:JSON.stringify({action:'live',tabId:1}),signal:AbortSignal.timeout(9000),
    });
    expect(live.headers.get('content-type')).toContain('ndjson');
    const reader = live.body!.getReader();
    let buffer = '';
    const images = new Set<string>();
    while (images.size < 2) {
      const chunk = await reader.read();
      expect(chunk.done).toBe(false);
      buffer += Buffer.from(chunk.value!).toString();
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.image) {
          expect(frame.image).toMatch(/^\/9j/);
          images.add(frame.image);
        }
      }
    }
    await expect(command('live',{tabId:1})).rejects.toThrow(/已有实时预览/);
    expect(await command('new_tab',{url:second})).toMatchObject({
      title:'Second',tabs:[{id:1,active:false},{id:2,active:true}],
    });
    // Switching tabs must end the old stream even if its client remains connected.
    while (!(await reader.read()).done) { /* drain previously queued frames */ }
    await command('grant');
    const lease = app.kernel.acquireLease();
    try {
      const tool = async(args:Record<string,unknown>)=>(await lease.invoke('browser_control',args,{
        taskId:session.id,sessionId:session.id,workspaceDir:'.',nodeId:'test',toolCallId:randomUUID(),runtimeId:'cloud-test',
      })).output;
      expect(await tool({action:'switch_tab',tabId:1})).toMatchObject({text:'First tab'});
      await expect(tool({action:'new_tab',url:'https://unlisted.invalid'})).rejects.toThrow(/跨站/);
      expect(await tool({action:'close_tab',tabId:1})).toMatchObject({text:'Second tab'});
      await command('take');
      await expect(tool({action:'inspect'})).rejects.toThrow(/接管/);
    } finally {await lease.release();}
    await expect(command('close_tab',{tabId:2})).rejects.toThrow(/最后/);
    expect(await command('close')).toMatchObject({open:false});
  } finally {
    await app.shutdown();
    for (const server of [api,firstPage,resource]) server.close();
    vi.unstubAllEnvs();
  }
},45000);
