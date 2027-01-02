import { learningAllowed, redactMemory } from '@harness/wiki';
import type { MemoryStore } from '../store-memory.js';
import type { ChatSession } from '../store.js';
import { resolveProjectIdentity } from './project-identity.js';

// Stable semantic keys, independent of the machine, model, language and session.
// Only closed choices can be learned without a tool call. Other preferences
// require a model-selected topic and the complete user-authored statement.
export const labels = {
  explanation: '解释方式', format: '排版方式', tone: '交流语气',
  language: '回复语言', detail: '回复详略', order: '回复顺序', plan: '协作方式',
} as const;
type Key = keyof typeof labels;
type Change = { key: Key; content?: string };
export type LearnPreference = (session: ChatSession, runId: string, text: string) => string | undefined;

export function isPreferenceStatement(text: string) {
  return /^(?:以后|今后|从现在起|我习惯|我偏好|我希望以后|我喜欢|请记住)[^\r\n]+$/.test(text) &&
    /回复|回答|解释|说明|举例|语气|交流|排版|格式|沟通|结论|计划|汇报/.test(text) &&
    !/[“”「」『』"<>@?？]|本次|这次|暂时|今天|仅限|不要记|不必记|权限|审批|授权|密码|密钥|令牌|token|secret|https?:|[A-Za-z]:\\/i.test(text) &&
    !text.includes('`') && redactMemory(text) === text;
}

export function classifiedPreference(text: string, key: unknown, content: unknown): Change {
  if (typeof key !== 'string' || !Object.hasOwn(labels, key) || text !== content || !isPreferenceStatement(text))
    throw new Error('仅能从用户本人本轮明确的长期交流偏好原文中提炼');
  return { key: key as Key, content: text };
}

export function preferenceChange(input: string): Change | undefined {
  const text = input.trim().replace(/[。！!.]$/, '');
  const forget = /^(?:请)?(?:忘记|忘掉|删除|清除)(?:我的?)?(回复语言|语言|回复详略|回复长度|回复顺序|协作方式|解释方式|排版方式|交流语气)(?:的)?(?:偏好|习惯|设置)$/.exec(text);
  if (forget) {
    const key = (Object.keys(labels) as Key[]).find(k => labels[k] === forget[1]);
    return { key: key ?? (forget[1] === '语言' ? 'language' : 'detail') };
  }
  const explicit = /^(?:请)?(?:记住[，,:：]?|以后|今后|从现在起|默认|始终|我希望以后|我习惯|我偏好)[，, ]*(?:请|都|你|默认|以后|给我)*(.+)$/.exec(text);
  if (!explicit) return;
  const request = explicit[1];
  const lang = /^(?:改用|用|使用)(中文|英文|英语|日语|法语|德语|西班牙语|繁体中文|简体中文)(?:回复|回答|交流)(?:我)?$/.exec(request);
  if (lang) return { key: 'language', content: '用' + (lang[1] === '英语' ? '英文' : lang[1]) + '回复' };
  const detail = /^(?:回复|回答)(?:请|要|尽量)?(简洁|简短|简明|详细|具体)(?:一?点|一些)?$/.exec(request);
  if (detail) return { key: 'detail', content: /详细|具体/.test(detail[1]) ? '详细回复' : '简洁回复' };
  if (/^(?:回答|回复)?先(?:给|说|讲)(?:出)?结论(?:，?再(?:解释|说原因))?$/.test(request))
    return { key: 'order', content: '先给结论，再解释' };
  if (/^先(?:解释|分析)(?:，?再给结论)?$/.test(request))
    return { key: 'order', content: '先分析，再给结论' };
  if (/^复杂任务先(?:给|列|说)(?:出)?(?:简短)?计划$/.test(request))
    return { key: 'plan', content: '复杂任务先列简短计划' };
}

export function canLearn(memory: MemoryStore, session: ChatSession, forgetting = false) {
  const privacy = memory.getPrivacySettings();
  const project = resolveProjectIdentity(session.workspaceDir).projectId;
  return forgetting ? !privacy.isolatedProjectIds.includes(project) : learningAllowed(privacy, project);
}

export function applyPreference(memory: MemoryStore, session: ChatSession, runId: string, change: Change) {
  const { key, content } = change;
  if (!canLearn(memory, session, !content)) return;
  const predicate = 'personal.' + key;
  if (!content) return memory.forgetPersonalPreferences(predicate);
  return memory.transaction(() => {
    const active = memory.personalPreferences(predicate).filter(c => c.status === 'active');
    const old = active[0];
    if (active.length > 1 || (old && (!old.enabled || !old.pinned || old.invalidatedAt)))
      throw new Error('该偏好存在冲突或已停用，请先核对记忆卡片');
    if (old?.content === content) return old;
    const draft: Parameters<MemoryStore['create']>[0] = { scope: 'user', kind: 'preference', subject: 'user', predicate,
      title: labels[key], content, pinned: true, tags: ['direct-chat'],
      sourceSessionId: session.id, sourceRunId: runId };
    const saved = old ? memory.supersede(old.id, draft) : memory.create(draft);
    if (memory.get(saved.id)?.content !== content || (old && memory.get(old.id)?.supersededBy !== saved.id))
      throw new Error('个人偏好回读失败');
    return saved;
  });
}
