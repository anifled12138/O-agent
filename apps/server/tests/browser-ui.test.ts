import { expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { MockModelClient } from '@harness/provider';
import { chromium } from 'playwright-core';
import { HarnessServerApp } from '../src/app.js';
import type { BrowserSessions } from '../src/plugins/browser.js';

it.runIf(process.env.HARNESS_BROWSER_UI === '1')('supports the built workbench and user takeover', async () => {
  const server = new HarnessServerApp({
    dataDir:':memory:',runtimeId:'browser-ui',runtimeName:'UI',runtimeKind:'local',masterSecret:'test',
    webDistDir:resolve('apps/web/dist'),
  });
  await server.init();
  const listener = createServer(getRequestListener(server.app.fetch));
  const fixture = createServer((_,res) => {
    res.setHeader('Content-Type','text/html');
    res.end(`<title>Preview fixture</title><button style="width:300px;height:200px"
      onclick="if(document.title==='Clicked')this.textContent='Delivered';document.title='Clicked'">Click me</button>`);
  });
  const listen = async (s: typeof fixture) => {
    s.listen(0,'127.0.0.1');
    await once(s,'listening');
    const addr = s.address();
    if (!addr || typeof addr === 'string') throw Error('Missing port');
    return 'http://127.0.0.1:' + addr.port;
  };
  const browser = await chromium.launch({executablePath:process.env.HARNESS_BROWSER_PATH,chromiumSandbox:true});
  try {
    const host = await listen(listener);
    const target = await listen(fixture);
    const configured = await server.app.request('/api/v2/providers',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:'demo',kind:'openai',name:'demo',baseUrl:target+'/v1',apiKey:'fake',model:'gpt-5.2',
        models:[{id:'gpt-5.2',enabled:true,supportsReasoning:true,supportsVision:true,contextWindow:65536}]})});
    expect(configured.status).toBe(200);
    const session = await server.app.request('/api/v2/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:'Preview session'})});
    const {session:{id}} = await session.json() as {session:{id:string}};
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(7000);
    const button = (name:string) => page.getByRole('button',{name,exact:true});
    await page.goto(host);
    await page.getByText('Preview session',{exact:true}).first().click();
    const modelTrigger = page.getByLabel('选择模型与思考强度');
    await modelTrigger.click();
    const effortDialog = page.getByRole('dialog', { name: '模型与思考强度设置' });
    await effortDialog.getByRole('button', { name: '自动', exact: true }).click();
    expect(await modelTrigger.textContent()).toContain('自动');
    await effortDialog.getByRole('button', { name: '高', exact: true }).click();
    expect(await modelTrigger.textContent()).toContain('高');
    await page.keyboard.press('Escape');
    if (!(await button('浏览器').isVisible())) await button('工作台').click();
    await button('浏览器').click();
    await button('启用浏览器插件').click();
    await page.getByLabel('测试页面地址').fill(target);
    await button('打开').click();
    await page.getByText('Preview fixture',{exact:true}).waitFor();
    await page.getByText('实时预览',{exact:true}).waitFor({timeout:6000});
    await button('切换为定时截图').click();
    await page.getByText('定时截图',{exact:true}).waitFor();
    await page.route('**/api/v2/sessions/*/browser', async route => {
      if (route.request().postDataJSON().action === 'live') {
        await route.fulfill({status:503,body:'unavailable'});
      } else await route.continue();
    });
    await button('开启实时预览').click();
    await page.getByText('已降级为截图',{exact:true}).waitFor({timeout:6000});
    await page.unroute('**/api/v2/sessions/*/browser');
    await button('重试实时预览').click();
    await page.getByText('实时预览',{exact:true}).waitFor({timeout:6000});
    await button('新标签').click();
    await page.getByRole('button',{name:'关闭标签 2'}).waitFor();
    const originalTab = page.getByRole('button', { name: /^#1 / });
    await originalTab.click();
    await page.getByRole('button', { name: /^#1 /, pressed: true }).waitFor();
    await page.getByRole('button',{name:'关闭标签 2'}).click();
    await page.getByRole('button',{name:'关闭标签 2'}).waitFor({state:'detached'});
    await page.getByAltText('浏览器预览，点击页面可操作').click({position:{x:30,y:30}});
    await page.getByText('Clicked',{exact:true}).waitFor();
    const service = server.kernel.getService<BrowserSessions>('browser.sessions')!;
    expect(await service.observation(id,true)).toBeUndefined();
    await page.getByRole('checkbox',{name:/允许截图发给/}).check();
    await button('交给 Agent').click();
    await button('人工接管').waitFor();
    expect((await service.observation(id,false,async bytes=>bytes.length ? 'OCR verified' : ''))?.content).toContain('OCR verified');
    const inspect = async () => {
      const lease = server.kernel.acquireLease();
      try {
        const result = await lease.invoke('browser_control',{action:'inspect'}, {
          taskId:id, sessionId:id, workspaceDir:'.', nodeId:'test', toolCallId:'inspect', runtimeId:'browser-ui',
        });
        return result.output;
      } finally { await lease.release(); }
    };
    expect(await inspect()).toMatchObject({title:'Clicked'});
    const put = async (expected:string) => server.app.request('/api/v2/sessions/'+id+'/contract',{
      method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({goal:'Submit form',browserCheck:{url:target,expected:[expected]}}),
    });
    expect((await put('')).status).toBe(400);
    expect((await put('Delivered')).status).toBe(200);
    expect(server.acceptanceContract.getContract(id)?.browserCheck?.url).toBe(target+'/');
    const servicePage = await service.verify(id,target+'/', ['Delivered']);
    expect(servicePage.passed).toBe(false);
    const observed:boolean[] = [];
    const model = new MockModelClient((req,idx) => {
      observed.push(req.messages.some(m=>m.attachments?.some(a=>a.dataUrl?.startsWith('data:image/jpeg;base64,'))));
      if (idx === 1) expect(req.messages.at(-1)?.content).toContain('Delivered');
      const toolCalls = idx === 1 ? [{id:'press',name:'browser_control',arguments:{action:'click',x:40,y:40}}] : [];
      return {content:'done',toolCalls,model:'mock',latencyMs:1,finishReason:toolCalls.length?'tool_calls':'stop',
        usage:{promptTokens:20,cachedPromptTokens:0,completionTokens:3,totalTokens:23}};
    });
    model.config.supportsVision = true;
    const reports:string[] = [];
    const result = await runRealAgentTurn({
      session:server.store.getSession(id)!,userContent:'Submit form',modelClient:model,kernel:server.kernel,
      bootstrap:server.bootstrap,store:server.store,toolManager:server.toolManager,branchManager:server.branchManager,
      asyncCoordinator:server.asyncCoordinator,scheduler:server.scheduler,approvalBroker:server.approvalBroker,
      interactionBroker:server.interactionBroker,hooks:server.runtimeHooks,signal:AbortSignal.timeout(15000),
      emit(ev) {
        if (ev.type === 'approval_required') server.approvalBroker.resolve(ev.approval.id,'allow');
        if (ev.type === 'verification_completed') reports.push(ev.report.status);
      },
    });
    expect(reports).toEqual(['failed','passed']);
    expect(result.run?.status).toBe('completed');
    expect(observed).toEqual([false,false,true]);
    expect(server.acceptanceContract.getContract(id)?.status).toBe('satisfied');
    await button('人工接管').click();
    await button('交给 Agent').waitFor();
    await expect(inspect()).rejects.toThrow(/接管/);
    expect(await service.observation(id,true)).toBeUndefined();
    expect((await service.verify(id,target+'/', ['Delivered'])).passed).toBe(false);
    await button('结束').click();
    await button('打开').waitFor();
    expect(await service.run(id,{action:'frame'})).toMatchObject({open:false});
    await page.getByRole('button',{name:/^工具与生态/}).click();
    await page.getByText('独立视觉模型',{exact:true}).first().click();
    const picker = page.getByLabel('辅助读图模型');
    await picker.selectOption({label:'demo · gpt-5.2'});
    await button('保存').click();
    await page.getByText('已保存。启用插件后对新图片生效。',{exact:true}).waitFor();
    await button('已停用（点击启用）').click();
    await button('已启用（点击停用）').waitFor();
    expect(server.kernel.getService('vision.model')).toBeTypeOf('function');
    expect(await picker.isDisabled()).toBe(true);
    await button('已启用（点击停用）').click();
    await button('已停用（点击启用）').waitFor();
    expect(server.kernel.getService('vision.model')).toBeUndefined();
  } finally {
    await browser.close();
    listener.close();
    fixture.close();
    await server.shutdown();
  }
},45000);
