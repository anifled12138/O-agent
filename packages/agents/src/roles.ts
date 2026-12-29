import type { SubagentRoleProfile } from '@harness/protocol';

export type Role = SubagentRoleProfile & { maxTokens: number };

const read = ['list_files', 'read_file', 'grep_search', 'glob_files'];
const write = [...read, 'write_file', 'edit_file', 'run_command'];
const research = [...read, 'web_search', 'web_fetch'];

function preset(id: string, name: string, description: string, tools: string[]): Role {
  const writable = tools.includes('write_file');
  return {
    id, name, description, systemPrompt: description, builtIn: true,
    mode: writable ? 'writable_worktree' : 'read_only', allowedTools: tools,
    maxSteps: writable ? 32 : 8, timeoutMs: writable ? 600000 : 90000,
    maxTokens: writable ? 180000 : 48000, updatedAt: new Date().toISOString(),
  };
}

export const presets = [
  preset('researcher', '调研员', '只读调研，列出文件路径、行号和证据。', research),
  preset('implementer', '开发者', '在隔离目录实现需求并运行相关验证，说明改动和风险。', write),
  preset('reviewer', '审查员', '只读审查，按严重程度给出缺陷、依据和复现步骤。', read),
  preset('tester', '测试员', '在隔离目录编写测试并执行验证，报告命令和结果。', write),
];

export function bounded(value: unknown, max: number, field: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error(field + ' 必须是 1 到 ' + max + ' 的整数');
  return value;
}

export function validateRole(input: Partial<Role>, id: string, previous?: Role): Role {
  const r = { ...previous, ...input };
  const field = (s: unknown, max: number) => {
    if (typeof s !== 'string' || s.trim().length > max) throw new Error('角色字段无效或过长');
    return s.trim();
  };
  const optional = (s: unknown) => s == null ? null : field(s, 160) || null;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !field(r.name, 80)) throw new Error('角色 ID 或名称无效');
  const mode = r.mode ?? 'read_only';
  if (mode !== 'read_only' && mode !== 'writable_worktree') throw new Error('无效子代理模式');
  const base = mode === 'read_only' ? presets[0] : presets[1];
  const tools = r.allowedTools ?? base.allowedTools;
  if (!Array.isArray(tools) || tools.some(t => !base.allowedTools.includes(t)))
    throw new Error('工具超出该模式允许范围');
  return {
    id, name: field(r.name, 80), mode, builtIn: previous?.builtIn ?? false,
    description: field(r.description ?? '', 500),
    systemPrompt: field(r.systemPrompt ?? base.systemPrompt, 8000),
    allowedTools: [...new Set(tools)], providerId: optional(r.providerId),
    modelId: optional(r.modelId), defaultEffort: optional(r.defaultEffort),
    maxSteps: bounded(r.maxSteps ?? base.maxSteps, 200, 'maxSteps'),
    maxTokens: bounded(r.maxTokens ?? base.maxTokens, 5000000, 'maxTokens'),
    timeoutMs: bounded(r.timeoutMs ?? base.timeoutMs, 3600000, 'timeoutMs'),
    updatedAt: new Date().toISOString(),
  };
}

export function resolveRole(roles: Role[], args: Record<string, unknown>) {
  const requested = String(args.roleId ?? args.role ?? '').trim();
  const role = roles.find(r => r.id === requested) ?? (!args.roleId ? roles.find(r => r.name === requested) : undefined)
    ?? (!args.roleId && roles.find(r => r.id === (args.mode === 'writable_worktree' ? 'implementer' : 'researcher')));
  if (!role || (args.mode && args.mode !== role.mode)) throw new Error('角色不存在或模式不匹配');
  return { ...role,
    name: requested && requested !== role.id && requested !== role.name ? requested.slice(0, 80) : role.name,
    maxSteps: bounded(args.maxSteps ?? role.maxSteps, role.maxSteps, 'maxSteps'),
    timeoutMs: bounded(args.timeoutMs ?? role.timeoutMs, role.timeoutMs, 'timeoutMs'),
    maxTokens: bounded(args.maxTokens ?? role.maxTokens, role.maxTokens, 'maxTokens'),
  };
}

export function prepareBatch(roles: Role[], args: Record<string, unknown>) {
  const batch = args.tasks ?? [args];
  if (!Array.isArray(batch) || !batch.length || batch.length > 8) throw new Error('每批允许 1 到 8 个任务');
  return batch.map(entry => {
    const prompt = entry?.task ?? entry?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) throw new Error('任务描述无效');
    return { role: resolveRole(roles, { ...args, ...entry }), prompt };
  });
}

// Only consider enabled text models from the parent provider. An explicit binding always wins.
export function routeModel(role: Role, enabled: string[]) {
  if (role.providerId || role.modelId || !role.builtIn) return role.modelId;
  const lightweight = /^(gpt-5(\.\d+)?-(mini|nano)|deepseek-(v4-)?flash|gemini-[\d.]+-flash(-lite)?|claude-haiku-[\d-]+)(-preview)?$/;
  const flagship = /^(gpt-5(\.\d+)?|deepseek-v4-pro|gemini-[\d.]+-pro|claude-(opus|sonnet)-[\d-]+)(-preview)?$/;
  return enabled.find(id => (role.id === 'researcher' ? lightweight : flagship).test(id));
}
