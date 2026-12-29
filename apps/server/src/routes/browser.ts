import { OcrSettings, type PdfReader } from '../plugins/vision-bridge.js';
import type { Context, Hono } from 'hono';
import type { BrowserCheckProposal } from '@harness/protocol';
import { remoteBrowser } from './nodes.js';
import { browserPanel } from '../plugins/browser-relay.js';
import { bindBrowserHost, type BrowserSessions } from '../plugins/browser.js';
import type { ServerRouteContext } from './context.js';

/**
 * Browser control, vision model / OCR bridge settings, and acceptance contract routes (Track 4 territory).
 */
export function registerBrowserRoutes(app: Hono, ctx: ServerRouteContext): void {
  ctx.acceptanceContract.configureBrowserPolicy(ctx.config.runtimeKind === 'cloud');
  bindBrowserHost(ctx.kernel,ctx.runtimeHooks,{
    dataDir:ctx.config.dataDir,
    remote: id => remoteBrowser(ctx, id),
    authenticated:Boolean(ctx.config.authToken?.trim()),
    activeVisionEndpoint: () => ctx.pluginCenter.isEnabled('core:vision-model')
      ? ctx.pluginCenter.visionModels?.settings().selected?.endpoint : undefined,
    requireVisible(id) {
      const check:BrowserCheckProposal | undefined = ctx.acceptanceContract.getContract(id)?.browserCheck;
      return check?.requireVisible !== false;
    },
  });

  const ocr = new OcrSettings(ctx.store);
  ctx.kernel.provideService(ctx.kernel.rootScope,'vision.settings',ocr);
  function checkOrigin(c:Context) {
    c.header('Cache-Control','no-store');
    const origin = c.req.header('origin');
    if (
      origin &&
      origin !== new URL(c.req.url).origin &&
      !ctx.extraOrigins.includes(origin) &&
      (!ctx.config.authToken ||
        !ctx.isValidAuthToken(c.req.header('authorization')?.replace(/^Bearer\s+/i, '')))
    ) {
      return c.json({ error: '请通过 O-Agent 同源页面访问' }, 403);
    }
  }

  app.get('/api/v2/plugins/vision-bridge/settings', c=>checkOrigin(c) ?? c.json(ocr.settings()));
  app.put('/api/v2/plugins/vision-bridge/settings',async c=>{
    const blocked = checkOrigin(c);
    if (blocked) return blocked;
    if (!c.req.header('content-type')?.includes('application/json')) return c.json({error:'需要 JSON 请求'},415);
    try { return c.json(ocr.save(await c.req.json())); }
    catch (e) { return c.json({error:e instanceof Error?e.message:'无效 OCR 配置'},400); }
  });
  app.post('/api/v2/sessions/:id/vision/pdf',async c=>{
    const blocked = checkOrigin(c);
    if (blocked) return blocked;
    if (!c.req.header('content-type')?.includes('application/json')) return c.json({error:'需要 JSON 请求'},415);
    const session = ctx.store.getSession(c.req.param('id'));
    if (!session) return c.json({error:'会话不存在'},404);
    if (session.executionNodeId!==ctx.config.runtimeId) return c.json({error:'请在工作区所在节点读取 PDF'},409);
    const read = ctx.kernel.getService<PdfReader>('vision.pdf');
    if (!read) return c.json({error:'请先启用本地 OCR 视觉桥接'},409);
    try {
      const {path,page,startPage,endPage,render} = await c.req.json();
      if (typeof path !== 'string') return c.json({error:'需要 PDF 工作区相对路径'},400);
      const result = await read(session.workspaceDir,path,{page,startPage,endPage},render,c.req.raw.signal);
      return c.json({...result,mimeType:result.image?'image/png':undefined});
    } catch (e) { return c.json({error:e instanceof Error?e.message:'PDF 处理失败'},400); }
  });

  // HAR omits queries, cookies and bodies. Download paths are local to the
  // execution node and only valid until that browser session closes.
  for (const action of ['har', 'downloads'] as const) {
    app.get('/api/v2/browser/:sessionId/' + action, async c => {
      const blocked = checkOrigin(c);
      if (blocked) return blocked;
      if (!ctx.config.authToken?.trim()) return c.json({error:'浏览器诊断需要配置 HARNESS_AUTH_TOKEN'},403);
      const id = c.req.param('sessionId')!;
      if (!ctx.store.getSession(id)) return c.json({error:'会话不存在'},404);
      try {
        const remote = remoteBrowser(ctx, id);
        if (remote) return c.json(await remote({action}, false));
        const browser = ctx.kernel.getService<BrowserSessions>('browser.sessions');
        if (!browser) return c.json({error:'请先启用浏览器插件'},409);
        return c.json(await browserPanel(browser, id, {action}, c.req.raw.signal));
      } catch (error) { return c.json({error:String(error).slice(0,350)},409); }
    });
  }

  app.post('/api/v2/sessions/:id/browser', async (c) => {
    const blocked = checkOrigin(c);
    if (blocked) return blocked;
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    if (!c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: '需要 JSON 请求' }, 415);
    }
    const browser = ctx.kernel.getService<BrowserSessions>('browser.sessions');
    const assigned = session.executionNodeId !== ctx.config.runtimeId;
    if (!browser && !assigned) return c.json({ enabled: false, cloud: ctx.config.runtimeKind === 'cloud' });
    if ((assigned || browser?.cloud) && !ctx.config.authToken?.trim()) {
      return c.json({ error: '服务器需先配置 HARNESS_AUTH_TOKEN 才能使用浏览器' }, 403);
    }
    try {
      const command = await c.req.json<Record<string, unknown>>();
      if ((command.action === 'har' || command.action === 'downloads') && !ctx.config.authToken?.trim())
        return c.json({error:'浏览器诊断需要配置 HARNESS_AUTH_TOKEN'},403);
      const remote = remoteBrowser(ctx, id);
      if (remote) return c.json(await remote(command, false));
      if (!browser) return c.json({error:'请先启用浏览器插件'},409);
      if (command.action === 'live') return await browser.live(id, Number(command.tabId), c.req.raw.signal);
      const vision = ctx.pluginCenter.isEnabled('core:vision-model')
        ? ctx.pluginCenter.visionModels?.settings().selected
        : null;
      if (command.action === 'grant' && command.visionId && command.visionId !== vision?.endpoint) {
        return c.json({ error: '视觉模型已变更，请重新授权' }, 409);
      }
      return c.json({
        ...(await browserPanel(browser, id, command, c.req.raw.signal)),
        vision: vision ? { label: vision.label, id: vision.endpoint } : undefined,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message.slice(0, 350) : '浏览器操作失败' }, 400);
    }
  });

  app.get('/api/v2/plugins/vision-model/settings', (c) => c.json(ctx.pluginCenter.visionModels!.settings()));

  app.put('/api/v2/plugins/vision-model/settings', async (c) => {
    try {
      const body = await c.req.json<{ providerId: string; model: string } | null>();
      if (ctx.pluginCenter.isEnabled('core:vision-model')) {
        return c.json({ error: '请先停用独立视觉模型，再更改配置' }, 409);
      }
      return c.json(ctx.pluginCenter.visionModels!.save(body));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '保存视觉模型失败' }, 400);
    }
  });

  // P0 Task Acceptance Contract Management
  app.get('/api/v2/sessions/:id/contract', (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    return c.json({ contract: ctx.acceptanceContract.getContract(id) ?? null });
  });

  app.put('/api/v2/sessions/:id/contract', async (c) => {
    const id = c.req.param('id');
    const session = ctx.store.getSession(id);
    if (!session) return c.json({ error: '会话不存在' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as {
      goal?: string;
      allowedPaths?: string[];
      forbiddenPaths?: string[];
      criteria?: string[];
      requiredFiles?: string[];
      verificationCommands?: string[];
      browserCheck?: BrowserCheckProposal | null;
    };
    try {
      const contract = ctx.acceptanceContract.upsertContract(id, body);
      return c.json({ ok: true, contract });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : '验收条件无效' }, 400);
    }
  });

  app.delete('/api/v2/sessions/:id/contract', (c) => {
    const id = c.req.param('id');
    ctx.acceptanceContract.clearContract(id);
    return c.json({ ok: true });
  });
}
