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
    await server.app.request('/api/v2/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Separate draft' }) });
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    page.setDefaultTimeout(7000);
    const button = (name:string) => page.getByRole('button',{name,exact:true});
    await page.goto(host);
    await page.getByText('Preview session',{exact:true}).first().click();
    const newTask = await button('新任务').boundingBox();
    const row = await page.locator('[data-oa-region="sidebar-sessions"] .group').first().boundingBox();
    expect(newTask?.height).toBe(row?.height);
    expect(newTask?.width).toBe(row?.width);
    // Simulate the wallpaper extension applying panel shadows after the app CSS.
    const wallpaper = await page.addStyleTag({content: `
      html.oa-wp2-on [data-oa-region="composer"] { box-shadow: 0 10px 30px #0006 !important }
      html.oa-wp2-on .oa-chat-footer { background: #111 !important; backdrop-filter: blur(16px) !important }
    `});
    await page.evaluate("document.documentElement.classList.add('oa-wp2-on')");
    const shell = await page.evaluate(`Array.from(document.querySelectorAll('.oa-chat-footer, .oa-chat-footer > .oa-chat-column'))
      .map(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).boxShadow])`);
    expect(shell).toEqual([['rgba(0, 0, 0, 0)', 'none'], ['rgba(0, 0, 0, 0)', 'none']]);
    expect(await page.evaluate(`getComputedStyle(document.querySelector('[data-oa-region="composer"]')).boxShadow`)).toBe('none');
    await button('文件变更').click();
    await button('收起右侧工作台').waitFor();
    const tints = await page.evaluate<string[]>(`Array.from(document.querySelectorAll('.oa-sidebar-surface'))
      .map(el => getComputedStyle(el).backgroundColor)`);
    expect(tints).toHaveLength(2);
    expect(tints[1]).toBe(tints[0]);
    expect(tints[1]).toContain('rgba');
    expect(await page.evaluate("getComputedStyle(document.querySelector('.oa-drawer-surface > :first-child')).backgroundColor"))
      .toBe('rgba(0, 0, 0, 0)');
    await button('收起右侧工作台').click();
    await page.evaluate("document.documentElement.classList.remove('oa-wp2-on')");
    await wallpaper.evaluate(el => el.remove());
    const columns = page.locator('.oa-chat-gutter > .oa-chat-column');
    for (const width of [1920, 1120, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await columns.first().waitFor({ state: 'attached' });
      const [history, composer] = await columns.evaluateAll(nodes => nodes.map(node => {
        const { left, width } = (node as unknown as { getBoundingClientRect(): { left: number; width: number } }).getBoundingClientRect();
        return { left, width };
      }));
      console.log('Chat layout', width, history, composer);
      expect(Math.abs(history.left - composer.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(history.width - composer.width)).toBeLessThanOrEqual(1);
      if (width === 1920) expect(history.width).toBeGreaterThan(1000);
      expect(history.left + history.width).toBeLessThanOrEqual(width);
    }
    const composer = page.locator('.oa-chat-column textarea').first();
    const selectChat = (title: string) => page.getByText(title, { exact: true }).first().click();
    await composer.fill('A 未发送');
    // Dispatch through the actual paste handler without overwriting the user's clipboard.
    const pasteUpload = page.waitForResponse(res => res.url().endsWith('/attachments') && res.request().method() === 'POST');
    await page.evaluate(`(async node => {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#118844';
      ctx.fillRect(0,0,160,80);
      const items = new DataTransfer();
      items.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))], 'test.png', {type:'image/png'}));
      node.dispatchEvent(new ClipboardEvent('paste', {clipboardData:items, bubbles:true, cancelable:true}));
    })(document.querySelector('.oa-chat-column textarea'))`);
    const { attachment: original } = await (await pasteUpload).json();
    await button('预览 test.png').click();
    const viewer = page.getByRole('dialog', { name: '附件预览' });
    await viewer.getByRole('button', { name: '旋转' }).click();
    const canvas = viewer.locator('canvas');
    await expect.poll(() => canvas.getAttribute('width')).toBe('80');
    await button('撤销').click();
    await button('裁剪').click();
    await expect.poll(() => canvas.getAttribute('width')).toBe('160');
    const area = (await canvas.boundingBox())!;
    await page.mouse.move(area.x+10, area.y+10);
    await page.mouse.down();
    await page.mouse.move(area.x+110, area.y+60);
    await page.mouse.up();
    await expect.poll(() => canvas.getAttribute('width')).toBe('100');
    await button('框选标注').click();
    const cropped = (await canvas.boundingBox())!;
    await page.mouse.move(cropped.x+10, cropped.y+10);
    await page.mouse.down();
    await page.mouse.move(cropped.x+60, cropped.y+35);
    await page.mouse.up();
    await page.route('**/api/v2/sessions/*/attachments', route =>
      route.fulfill({ status: 413, body: 'fixture oversized' }), { times: 1 });
    await button('应用修改').click();
    await viewer.getByText('保存失败，原图未更改').waitFor();
    expect(await page.locator('[aria-label="预览 test.png"]').count()).toBe(1);
    await button('应用修改').click();
    const edited = button('预览 test-edited.png');
    await edited.waitFor();
    await selectChat('Separate draft');
    expect(await composer.inputValue()).toBe('');
    expect(await edited.count()).toBe(0);
    await composer.fill('B 未发送');
    await selectChat('Preview session');
    expect(await composer.inputValue()).toBe('A 未发送');
    await edited.waitFor();
    server.store.saveMessage({ id: 'image-history', sessionId: id, role: 'user', content: '之前发送的图片',
      createdAt: new Date(Date.now() - 47000).toISOString(), toolCalls: [], attachments: [{ ...original, dataUrl: undefined }] });
    server.store.saveMessage({ id: 'ordered-response', sessionId: id, role: 'assistant',
      content: '先查目录。再跑测试。测试通过。', reasoning: '第一轮第二轮', createdAt: new Date().toISOString(),
      toolCalls: [
        { id: 'list', name: 'list_files', args: {}, status: 'done', position: { text: 5, reasoning: 3 },
          durationMs: 35, startedAt: '2026-01-01T01:00:00Z' },
        { id: 'cmd', name: 'run_command', args: { command: 'npm test' }, status: 'done', position: { text: 10, reasoning: 6 },
          durationMs: 745, startedAt: '2026-01-01T01:00:01Z' },
      ] });
    await page.reload();
    const answer = page.locator('[data-role="assistant"]').filter({ hasText: '测试通过。' }).first();
    await answer.waitFor();
    const thought = answer.getByText('思考过程', { exact: true });
    const processToggle = answer.getByRole('button', { name: /执行过程/ });
    expect(await thought.count()).toBe(1);
    expect(await processToggle.getAttribute('aria-expanded')).toBe('false');
    expect(await answer.innerText()).not.toMatch(/第一轮|先查目录|再跑测试|运行终端命令/);
    await thought.click();
    expect(await answer.innerText()).toMatch(/第一轮[\s\S]*第二轮/);
    await thought.click();
    await processToggle.click();
    expect(await answer.innerText()).toMatch(/先查目录。[\s\S]*浏览工作区目录[\s\S]*35ms[\s\S]*再跑测试。[\s\S]*运行终端命令[\s\S]*745ms[\s\S]*测试通过。/);
    await answer.getByText('运行终端命令').first().click();
    expect(await answer.locator('time').count()).toBe(0);
    expect(await answer.innerText()).toMatch(/用时 47s/);
    expect(await page.locator('[data-role="user"]').filter({ hasText: '之前发送的图片' }).locator('time').count()).toBe(1);
    await processToggle.click();
    expect(await answer.innerText()).not.toContain('先查目录。');
    expect(await answer.innerText()).toContain('测试通过。');
    await edited.waitFor();
    expect(await composer.inputValue()).toBe('A 未发送');
    await edited.click();
    const preview = viewer.locator('img');
    await preview.waitFor();
    expect(await page.evaluate(`(img => {
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img,0,0);
      return [img.naturalWidth, img.naturalHeight, ...ctx.getImageData(10,20,1,1).data];
    })(document.querySelector('dialog img'))`)).toEqual([100,50,255,71,71,255]);
    await page.keyboard.press('Escape');
    await button('移除 test-edited.png').click();
    await button('预览 test.png').click();
    await button('旋转').click();
    await button('添加到输入框').click();
    await edited.waitFor();
    expect(await button('预览 test.png').count()).toBe(1);
    expect(await composer.inputValue()).toBe('A 未发送');
    await button('移除 test-edited.png').click();
    await composer.fill('');
    await selectChat('Separate draft');
    expect(await composer.inputValue()).toBe('B 未发送');
    await selectChat('Preview session');
    expect(await composer.inputValue()).toBe('');
    let release!: () => void;
    const pendingUpload = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/v2/sessions/*/attachments', async route => {
      await pendingUpload;
      await route.continue();
    }, { times: 1 });
    const uploading = page.waitForRequest(req => req.url().endsWith('/attachments') && req.method() === 'POST');
    await page.locator('.oa-chat-column input[type=file]').setInputFiles({
      name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('session A only'),
    });
    await uploading;
    await selectChat('Separate draft');
    const uploaded = page.waitForResponse(res => res.url().endsWith('/attachments'));
    release();
    await uploaded;
    expect(await button('预览 draft.txt').count()).toBe(0);
    await selectChat('Preview session');
    await button('预览 draft.txt').click();
    await viewer.getByText('session A only').waitFor();
    await button('关闭预览').click();
    await button('移除 draft.txt').click();
    const modelTrigger = page.getByLabel('选择模型与思考强度');
    await modelTrigger.click();
    const effortDialog = page.getByRole('dialog', { name: '模型与思考强度设置' });
    await effortDialog.getByRole('button', { name: '低', exact: true }).click();
    expect(await modelTrigger.textContent()).toContain('低');
    await page.keyboard.press('ArrowRight');
    expect(await effortDialog.locator('[aria-pressed=true]').textContent()).not.toBe('低');
    await effortDialog.getByRole('button', { name: '高', exact: true }).click();
    expect(await modelTrigger.textContent()).toContain('高');
    await page.keyboard.press('Escape');
    await button('更多操作').click();
    await page.getByRole('menuitem', { name: /浏览器/ }).click();
    await button('启用浏览器').click();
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
    await page.getByRole('button',{name:/^扩展/}).click();
    await page.getByText('独立视觉模型',{exact:true}).first().click();
    const picker = page.getByLabel('辅助读图模型');
    await picker.selectOption({label:'demo / gpt-5.2'});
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
