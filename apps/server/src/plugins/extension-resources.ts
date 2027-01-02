import { newId, type JsonSchema } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';
import { evaluateToolApproval } from '../approval.js';
import type { ChatSession } from '../store.js';
import { resolveProjectIdentity } from './project-identity.js';
import type { BrowserSessions } from './browser.js';
import type { WikiLookup } from './domain-wiki.js';
import { CapabilityError, provideExtensionOperation } from './extension-capabilities.js';

type Args = Record<string, unknown>;
const string: JsonSchema = { type: 'string' };

export function registerResources(ctx: ServerRouteContext, notify: (message: string) => number, changed: (sessionId:string,title:string) => void) {
  const { kernel, store } = ctx;
  function sessionOp(id: string, description: string, fields: Record<string, JsonSchema>,
    execute: (session: ChatSession, input: Args, signal: AbortSignal) => Promise<unknown>) {
    provideExtensionOperation(kernel, kernel.rootScope, {
      info: { id, description, revision: 'v1', inputSchema: { type: 'object', additionalProperties: false,
        required: ['sessionId', ...Object.keys(fields)], properties: { sessionId: string, ...fields } } },
      async invoke(input, signal) {
        const session = store.getSession(String(input.sessionId));
        if (!session) throw new CapabilityError('会话不存在', 404);
        if (session.executionNodeId !== ctx.config.runtimeId || session.activeBranchId)
          throw new CapabilityError('请使用本机主会话', 403);
        return execute(session, input, signal);
      },
    });
  }
  sessionOp('session.read', '读取会话标题和用户、助手正文，不包含推理或工具调用', {}, async session => ({
    title: session.title, createdAt: session.createdAt, createdLocal: new Date(session.createdAt).toLocaleDateString('sv-SE'),
    messages: store.listMessages(session.id).filter(m => ['user','assistant'].includes(m.role))
      .map(({role, content}) => ({role, content})),
  }));
  sessionOp('session.rename', '仅在原标题匹配时更新会话名称', { expected: string, title: string },
    async (session, input) => {
      if (ctx.runManager.isRunning(session.id)) throw new CapabilityError('会话仍在运行，请等待本轮结束',409);
      const title = String(input.title).trim();
      if (!title) throw new CapabilityError('标题不能为空', 400);
      const result = store.withSessionWrite(() => {
        const current = store.getSession(session.id);
        if (!current || current.title !== input.expected) throw new CapabilityError('会话标题已被修改', 409);
        store.saveSession({ ...current, title, updatedAt: new Date().toISOString() });
        if (store.getSession(session.id)?.title !== title) throw new CapabilityError('标题回读失败', 422);
        return { title };
      });
      changed(session.id,title);
      return result;
    });
  sessionOp('workspace.read', '按工作区策略读取相对路径文件', { path: string }, async (session, input, signal) => {
    const args = { path: String(input.path) };
    const lease = kernel.acquireLease();
    try {
      const action = lease.getCapability('core.read_file')?.contract;
      if (!action || action.status !== 'active' || action.effectClass !== 'read_only' ||
          evaluateToolApproval(session.permissionProfile, action.name, args, action.tier, {
            source: 'cron', workspaceDir: session.workspaceDir, vaultDir: ctx.config.dataDir,
            effect: action.effectClass, protectVaultFiles: true,
          }).decision !== 'allow') throw new CapabilityError('工作区策略未允许读取该文件', 403);
      return (await lease.invoke(action.id, args, { workspaceDir: session.workspaceDir, sessionId: session.id,
        taskId: newId('read'), nodeId: ctx.config.runtimeId, runtimeId: ctx.config.runtimeId,
        toolCallId: newId('call'), source: 'cron', signal })).output;
    } finally { await lease.release(); }
  });
  sessionOp('memory.search', '按当前会话和项目范围检索已启用的记忆', { query: string }, async (session, input) => {
    if (kernel.getPluginState('core:memory') !== 'mounted') throw new CapabilityError('记忆插件未启用', 409);
    return store.memory.recall({ query: input.query, mode: 'search' },
      { ...resolveProjectIdentity(session.workspaceDir), sessionId: session.id });
  });
  sessionOp('knowledge.search', '检索经过审核的共享知识库', { query: string }, async (_, input) => {
    const lookup = kernel.getService<WikiLookup>('wiki.lookup');
    if (!lookup) throw new CapabilityError('知识库未启用', 409);
    return { items: (await lookup(String(input.query), kernel.listActiveCapabilities(), false))
      .map(({id,title,content}) => ({id,title,content})) };
  });
  sessionOp('browser.inspect', '读取已交给 Agent 的浏览器页面和诊断信息', {}, async (session, _, signal) => {
    const browser = kernel.getService<BrowserSessions>('browser.sessions');
    if (!browser) throw new CapabilityError('浏览器未启用', 409);
    return browser.run(session.id, { action: 'inspect' }, true, signal);
  });
  sessionOp('notification.local', '向已连接的工作台显示本地通知', { message: string }, async (_, input) => {
    const delivered = notify(String(input.message));
    if (!delivered) throw new CapabilityError('当前没有在线工作台', 409);
    return { enqueued: delivered };
  });
}
