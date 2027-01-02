import { schemaFor, type Microkernel, type Scope } from '@harness/kernel';
import { computeDigest, newId, type ClientExtensionManifestSpec, type ExtensionCapability } from '@harness/protocol';
import type { ServerRouteContext } from '../routes/context.js';

export const modelId = 'model.complete';
type Input = Record<string, unknown>;
export type ExtensionOperation = { info: ExtensionCapability; invoke(input: Input, signal: AbortSignal): Promise<unknown> };
export class CapabilityError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 | 422 | 502) { super(message); }
}
const record = (v: unknown): v is Input => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();

export function requests(client: ClientExtensionManifestSpec): Record<string, string> {
  const items = client.capabilityRequests ?? {};
  if ((client.capabilityRequests !== undefined && !record(client.capabilityRequests)) ||
      Object.entries(items).some(([id, purpose]) => !/^[a-zA-Z0-9_.-]+$/.test(id) ||
        Object.hasOwn(Object.prototype, id) || !text(purpose)) ||
      (client.modelPurpose !== undefined && (!text(client.modelPurpose) || Object.hasOwn(items, modelId))))
    throw Error('client.capabilityRequests 须为能力 ID 到非空用途的映射，模型用途只声明一次');
  return client.modelPurpose ? { ...items, [modelId]: client.modelPurpose } : items;
}

// Only native host code can publish a reviewed operation. Internal services, raw provider
// clients and credentials are never inferred from arbitrary registry entries.
export const operationPrefix = 'client.operation:';
export function provideExtensionOperation(kernel: Microkernel, scope: Scope, op: ExtensionOperation) {
  const { id, description, revision, inputSchema } = op.info;
  if (!/^[a-zA-Z0-9_.-]+$/.test(id) || id.startsWith('bundle.') || Object.hasOwn(Object.prototype, id) ||
      !text(description) || !text(revision) || inputSchema.type !== 'object' ||
      kernel.services.has(operationPrefix + id)) throw Error('Invalid or duplicate client operation: ' + id);
  const validate = schemaFor(inputSchema);
  kernel.provideService<ExtensionOperation>(scope, operationPrefix + id, {
    info: { id, description, revision, inputSchema },
    async invoke(input, signal) {
      signal.throwIfAborted();
      if (!validate(input)) throw new CapabilityError('请按能力目录中的 inputSchema 提供参数', 400);
      return op.invoke(input, signal);
    },
  });
}

export function modelOperation(ctx: ServerRouteContext): ExtensionOperation {
  return {
    info: { id: modelId, revision: 'v1', description: '向会话模型发送文本，可能产生费用，返回 {content}',
      inputSchema: { type: 'object', required: ['sessionId', 'messages'], additionalProperties: false, properties: {
        sessionId: { type: 'string' }, messages: { type: 'array', items: { type: 'object',
          required: ['role', 'content'], additionalProperties: false, properties: {
            role: { type: 'string', enum: ['system','user','assistant'] }, content: { type: 'string' },
          } } },
      } } },
    async invoke(input, signal) {
      if (!text(input.sessionId) || !Array.isArray(input.messages) || !input.messages.length ||
          Object.keys(input).some(k => k !== 'sessionId' && k !== 'messages'))
        throw new CapabilityError('需要 sessionId 和文本消息', 400);
      const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [];
      for (const m of input.messages) {
        if (!record(m) || (m.role !== 'system' && m.role !== 'user' && m.role !== 'assistant') ||
            !text(m.content) || Object.keys(m).some(k => k !== 'role' && k !== 'content'))
          throw new CapabilityError('仅支持 system/user/assistant 文本消息', 400);
        messages.push({ role: m.role, content: m.content });
      }
      const session = ctx.store.getSession(input.sessionId);
      if (!session) throw new CapabilityError('会话不存在', 404);
      const result = await ctx.resolveModelClient(session.providerId, session.model).complete({ messages, signal });
      if (result.finishReason !== 'stop' || result.toolCalls.length || !result.content.trim())
        throw new CapabilityError('模型未返回完整文本，请调整输入后重试', 422);
      return { content: result.content };
    },
  };
}

// Project only mounted portable pure handlers. A read_only label alone is never sufficient.
// Do not expose kernel sourceCode, secret names, service handles or arbitrary builtins.
export function operations(ctx: ServerRouteContext) {
  const result = new Map<string, ExtensionOperation>();
  for (const name of ctx.kernel.services.list()) {
    if (!name.startsWith(operationPrefix)) continue;
    const op = ctx.kernel.services.require<ExtensionOperation>(name);
    result.set(op.info.id, op);
  }
  const active = new Map(ctx.kernel.listActiveCapabilities().map(cap => [cap.id, cap]));
  for (const server of ctx.mcpManager.listServers('protocol')) {
    if (!server.enabled || server.status !== 'connected') continue;
    for (const tool of server.tools) {
      const cap = active.get('mcp.' + server.id + '.' + tool.name);
      if (!cap || !cap.tags.includes('mcp') || cap.name !== tool.registeredName || cap.status !== 'active') continue;
      const id = 'mcp.' + Buffer.from(cap.id).toString('base64url');
      const revision = computeDigest([cap.digest,server.updatedAt,server.transport,server.command,server.url,server.args]);
      result.set(id, {
        info: { id, revision, description: '外部调用，可能改变外部数据，限单次授权 ' + server.name + '/' + tool.name + ' ' + cap.description,
          inputSchema: { type:'object', required:['sessionId','args'], additionalProperties:false,
            properties:{ sessionId:{type:'string'}, args:cap.inputSchema } } },
        async invoke(input,signal) {
          if (!text(input.sessionId) || !record(input.args)) throw new CapabilityError('需要 sessionId 和 args',400);
          const session = ctx.store.getSession(input.sessionId);
          if (!session || session.executionNodeId !== ctx.config.runtimeId || session.activeBranchId)
            throw new CapabilityError('请选择本机主会话',403);
          const lease = ctx.kernel.acquireLease();
          try {
            if (lease.getCapability(cap.id)?.contract.digest !== cap.digest) throw new CapabilityError('MCP 已变化',409);
            const result = await lease.invoke(cap.id,input.args,{taskId:newId('extension'),nodeId:server.id,
              workspaceDir:session.workspaceDir,sessionId:session.id,toolCallId:newId('call'),runtimeId:ctx.config.runtimeId,signal});
            return result.output;
          } finally { await lease.release(); }
        },
      });
    }
  }
  for (const bundle of ctx.pluginBundleManager.listBundles()) {
    if (!bundle.enabled || bundle.lifecycleState !== 'mounted' || bundle.error) continue;
    for (const name of bundle.tools) {
      const id = 'bundle.' + bundle.id + '.' + name;
      const cap = active.get(id);
      if (!cap || cap.name !== name || cap.status !== 'active' || cap.version !== bundle.version ||
          !cap.tags.includes('plugin-bundle') || !cap.tags.includes(bundle.id) ||
          (cap.tier !== 'L1_FRAGMENT' && cap.tier !== 'L2_CAPSULE') || cap.effectClass !== 'read_only') continue;
      result.set(id, {
        info: { id, revision: cap.digest, description: cap.description, inputSchema: cap.inputSchema },
        async invoke(input, signal) {
          const lease = ctx.kernel.acquireLease();
          try {
            if (lease.getCapability(id)?.contract.digest !== cap.digest)
              throw new CapabilityError('工具版本已变更，请刷新目录', 409);
            // L1/L2 handlers runPureFragment with input only, without a session or workspace.
            const output = await lease.invoke(id, input, {
              taskId: newId('extension'), toolCallId: newId('call'), nodeId: bundle.id,
              runtimeId: ctx.config.runtimeId, workspaceDir: '', signal,
            });
            return output.output;
          } catch (error) {
            if (error instanceof CapabilityError) throw error;
            throw new CapabilityError('纯计算工具执行失败，请检查输入与目录中的 inputSchema', 422);
          } finally { await lease.release(); }
        },
      });
    }
  }
  return result;
}
