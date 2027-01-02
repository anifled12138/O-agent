import { computeDigest, type ToolInvocationRecord } from '@harness/protocol';

export type Observation = Pick<ToolInvocationRecord, 'toolName' | 'status' | 'argsDigest'> & { resourceName?: unknown };
export interface ReflectionTrace {
  outcome: string;
  referencedSkills?: string[];
  tools: { tool: string; calls: number; errors: number; denied: number; repeatedInputs: number; recovered: number }[];
}
export interface Reflection {
  evidence: string[];
  finding: string;
  adjustment: string;
  check: string;
}

// No prompts, commands, output, file names, account identifiers or stable argument hashes leave the projection.
export function traceForReflection(outcome: string, calls: Observation[], known: ReadonlySet<string>,
  candidates: readonly { name: string }[] = [], skillTools: ReadonlySet<string> = new Set()): ReflectionTrace {
  const referenced = new Set<unknown>();
  const stats = new Map<string, ReflectionTrace['tools'][number]>();
  const inputs = new Map<string, Set<string>>();
  const failed = new Set<string>();
  for (const call of calls) {
    const tool = known.has(call.toolName) ? call.toolName : 'other';
    if (call.status === 'done' && skillTools.has(tool)) referenced.add(call.resourceName);
    const row = stats.get(tool) ?? { tool, calls: 0, errors: 0, denied: 0, repeatedInputs: 0, recovered: 0 };
    const seen = inputs.get(call.toolName) ?? new Set<string>();
    if (call.argsDigest && seen.has(call.argsDigest)) row.repeatedInputs++;
    if (call.argsDigest) seen.add(call.argsDigest);
    inputs.set(call.toolName, seen);
    row.calls++;
    if (call.status === 'denied') row.denied++;
    if (call.status === 'error') { row.errors++; failed.add(call.toolName); }
    if (call.status === 'done' && failed.delete(call.toolName)) row.recovered++;
    stats.set(tool, row);
  }
  // Reuse only names that are already visible in this request's candidate catalog.
  const referencedSkills = candidates.map(c => c.name).filter(name => referenced.has(name));
  return { outcome, tools: [...stats.values()], ...(referencedSkills.length ? { referencedSkills } : {}) };
}

export const reflectionInstruction = `
若有 prior，先独立判断当前任务，再审视这些历史执行统计是否与当前目标相关。相同输入可能是必要复核，工具随后成功不等于问题已解决。统计只能说明现象，不能推断失败原因，也不能据此排除可用能力。referencedSkills 是曾成功访问的候选，不代表任务成功。结合当前候选能力判断能否直接提供所需资源，优先验证来源，勿把未查到当作不存在。建议应给出可行路径，不能把历史受阻的操作一概禁用。没有可迁移改进时 reflection 为 null。否则在原 JSON 增加 reflection，提出一项最小、可验证、限本轮的方法改进，不改变原目标、权限或验收要求。只写短句，不写命令。格式 {"evidence":["历史中真实出现的工具名"],"finding":"观察到的现象和数字","adjustment":"建议怎样做","check":"如何独立检验，什么情况下放弃"}。`;

export function parseReflection(value: unknown, prior: readonly ReflectionTrace[]): Reflection | undefined {
  if (!value || typeof value !== 'object') return;
  const r = value as Reflection;
  const observed = new Set(prior.flatMap(t => t.tools.map(s => s.tool)));
  if (!Array.isArray(r.evidence) || !r.evidence.length ||
      !r.evidence.every(tool => tool !== 'other' && observed.has(tool)) ||
      ![r.finding, r.adjustment, r.check].every(s => typeof s === 'string' && !!s.trim() && !/[\r\n<>]/.test(s))) return;
  return { evidence: [...new Set(r.evidence)], finding: r.finding, adjustment: r.adjustment, check: r.check };
}


// Only catalog symbols and observations survive a turn. No generated prose is executable or persisted.
export interface MethodSample {
  tokens: number;
  calls: number;
  errors: number;
  denied: number;
}
export interface LearnedMethod {
  methodId?: string;
  revision?: string;
  fingerprint?: string;
  capabilityVersions?: Record<string, string>;
  sequence?: string[];
  skill?: string;
  tools: string[];
  sample: MethodSample;
  reuse?: MethodSample;
}
export type Review = { index: number; action: 'keep' | 'drop' };

export function verifiedMethod(calls: Observation[], known: ReadonlySet<string>, tokens: number,
  skill?: string, capabilityVersions?: Record<string, string>): LearnedMethod | undefined {
  const tools = [...new Set(calls.filter(c => c.status === 'done' && known.has(c.toolName)).map(c => c.toolName))];
  if (!tools.length || !Number.isSafeInteger(tokens) || tokens <= 0) return;
  const sequence = calls.filter(c => c.status === 'done' && known.has(c.toolName)).map(c => c.toolName);
  return { ...(skill ? { skill } : {}), sequence, capabilityVersions,
    fingerprint: computeDigest([skill, sequence, capabilityVersions]), tools, sample: { tokens, calls: calls.length,
    errors: calls.filter(c => c.status === 'error').length, denied: calls.filter(c => c.status === 'denied').length } };
}

export const methodInstruction = `
methods 是历史验收通过的工具首次成功顺序，sample 为首次消耗，reuse 为最近复用消耗，任务规模可能不同。先判断任务。仅同类且有帮助时在原 JSON 增加 review:{"index":从0开始的下标,"action":"keep"}，若有证据表明方法失效或浪费则 drop。不相关或不确定省略。不改变权限，勿机械重复。`;

export function parseReview(input: unknown, methods: readonly LearnedMethod[], skill?: string): Review | undefined {
  const { index, action } = (input ?? {}) as Partial<Review>;
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || !methods[index] ||
      methods[index].skill !== skill || (action !== 'drop' && action !== 'keep')) return;
  return { index, action };
}
