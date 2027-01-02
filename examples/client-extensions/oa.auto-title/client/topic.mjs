/**
 * 纯函数：prompt 组装、模型输出解析、标题拼接、重写时机判定。
 * 无 DOM / 无网络依赖，可在 Node 下直接测试。
 *
 * 标题由模型一次调用生成，格式：`MM/DD 类型：事件叙述`。
 */

export const OWN_PREFIX = /^\d{2}\/\d{2}\s+/;

export const TITLE_KINDS = ['开发', '修复', '调研', '配置', '写作', '整理', '评审', '答疑', '讨论'];

/**
 * harness 自动注入的续跑/上下文提示，不是用户真正说的话，不能进 prompt。
 */
const BOILERPLATE_PATTERNS = [
  /^请基于已有执行轨迹/,
  /^默认跟随用户的语言回复/,
  /^\[本轮参考上下文/,
  /^\[工作现场回填\]/,
  /^\[运行时提示\]/,
  /^spawn_subagent 使用 role/,
  /^继续。?$/,
];

export function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function dateStamp(iso) {
  const parsed = new Date(iso || Date.now());
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
}

export function cleanText(value) {
  return String(value ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[A-Za-z]:\\[^\s]+/g, ' ')
    .replace(/\b[\w.-]+\/[\w./-]+/g, ' ')
    .replace(/[#>*_~|\[\]{}()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        return String(part.text ?? part.content ?? part.value ?? '');
      })
      .join(' ');
  }
  if (content && typeof content === 'object') return String(content.text ?? content.content ?? '');
  return '';
}

export function truncate(value, max) {
  const chars = [...String(value)];
  return chars.length <= max ? String(value) : chars.slice(0, max).join('');
}

export function isBoilerplate(text) {
  const value = String(text ?? '').trim();
  return BOILERPLATE_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * 取出用于生成标题的用户发言：去掉 harness 注入提示和重复模板句。
 */
export function pickTexts(messages, limit = messages.length) {
  const raw = messages
    .filter((message) => message.role === 'user' && String(message.text ?? '').trim())
    .map((message) => cleanText(message.text))
    .filter((text) => text && !isBoilerplate(text));

  const tally = new Map();
  for (const text of raw) tally.set(text, (tally.get(text) ?? 0) + 1);

  let users = raw.filter((text) => (tally.get(text) ?? 0) === 1);
  if (!users.length) users = raw;
  if (!users.length) return [];
  if (users.length <= limit) return users;
  return [users[0], ...users.slice(-(limit - 1))];
}

// ————— 模型生成标题 —————

/**
 * 全局唯一的 system prompt：所有会话、所有阶段（首轮命名 / 长对话重写）共用同一份字节一致的文本。
 *
 * KV cache 要点：这里不能出现日期、会话 ID、消息条数、随机数等易变内容。
 * 供应商的 prompt cache 按前缀匹配，这段静态文本因此在跨会话、跨阶段都能命中缓存；
 * 变化的内容（对话本身）只放在最后一条 user 消息里。
 * 日期由 composeTitle 在本地拼，不经过模型。
 */
export const SYSTEM_PROMPT = `你是会话标题生成器。输入是一段用户与 AI 助手的对话，输出一条给用户看的会话标题。

输出格式：只输出一行，形如
<类型>：<事件叙述>

类型只能从这九个词里选一个：开发 修复 调研 配置 写作 整理 评审 答疑 讨论

事件叙述的要求：
- 讲清这次对话在做什么事：对什么对象、做了什么动作、要达成什么结果
- 中文  字，读起来是一句完整的话，而不是关键词堆砌
- 只写主线，不要罗列多个动作
- 不写日期、时间、文件名、代码、网址、引号、序号、Markdown

示例：
用户：帮我看看导出 CSV 为什么中文全是乱码
助手：定位到写文件时没带 BOM，已经修好
输出：修复：排查并修复 CSV 导出中文乱码

用户：帮我做个插件，按对话内容自动给会话起标题
助手：实现了 oa.auto-title 扩展并接好模型
输出：开发：编写按对话自动生成会话标题的插件

用户：这个设计文档的落地方案写得太虚了
助手：补充了灰度发布与回滚步骤
输出：写作：补充设计文档的灰度与回滚方案`;

// Preserve the full conversation; provider context handling owns input capacity.

/**
 * 组装送给模型的消息。
 *
 * KV cache 结构：
 *   [system: SYSTEM_PROMPT]                    ← 全局常量，跨会话复用
 *   [user: "## 会话开头" + 首条用户消息]        ← 同一会话内多次重写时字节不变
 *   [user: "## 最近进展" + 最近若干轮]          ← 唯一会变的部分，永远排在最后
 * 这样同一会话再次重写时，前缀完全一致，只有尾部增量需要重新计算。
 */
export function buildTitleMessages(messages) {
  const cleaned = (messages ?? [])
    .map((message) => ({ role: message.role === 'assistant' ? 'assistant' : 'user', text: cleanText(message.text) }))
    .filter((message) => message.text && !isBoilerplate(message.text));

  const firstUser = cleaned.find((message) => message.role === 'user');
  const head = firstUser ? firstUser.text : '';
  const recent = cleaned
    .map((message) => `${message.role === 'user' ? '用户' : '助手'}：${message.text}`);

  const content = ['## 会话开头', head, '', '## 最近进展', ...recent].join('\n');
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content },
  ];
}

const KIND_HINTS = [
  ['修复', /修复|排查|调试|报错|崩溃|异常|bug|修好|不生效|失败|错误|乱码/i],
  ['调研', /调研|对比|选型|评估|研究|比较|了解|查一下/],
  ['配置', /配置|安装|部署|设置|环境|依赖|接入/],
  ['写作', /文档|撰写|写作|总结|笔记|方案|润色/],
  ['评审', /评审|审查|review|检查代码/i],
  ['答疑', /为什么|是什么|怎么理解|原理|区别/],
  ['讨论', /讨论|商量|想法|是否应该/],
];

export function classifyKind(story) {
  const text = String(story ?? '');
  for (const [kind, pattern] of KIND_HINTS) if (pattern.test(text)) return kind;
  return '开发';
}

/** 解析模型输出：期望 “类型：事件叙述”，容错处理引号、序号、自带日期、冒号等变体。 */
export function parseTitleOutput(raw) {
  const firstLine =
    String(raw ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0] ?? '';
  let text = firstLine;
  if (!text) return null;

  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '');
  text = text.replace(/^(会话)?标题\s*[:：]\s*/, '');
  text = text.replace(/^[\s\-*•\d.、]+/, '');
  text = text.replace(/^\d{1,2}\/\d{1,2}\s*/, '');
  text = text.replace(/^[「『【"'[]+/, '').replace(/[」』】"'\]]+$/, '');
  text = text.replace(/[。.;；]+$/, '').trim();
  if (!text) return null;

  let kind = '';
  let story = '';
  // 分隔符后面什么都没写（如模型只回了 “开发：”）：无叙述可讲，视为无效输出。
  if (/^[^：・|｜:：]+\s*[：・|｜:：]\s*$/.test(text)) return null;
  const split = text.match(/^([^：・|｜:：]+)\s*[：・|｜:：]\s*(.+)$/);
  if (split && TITLE_KINDS.includes(split[1].trim())) {
    kind = split[1].trim();
    story = split[2].trim();
  } else if (split) {
    kind = classifyKind(split[2]);
    story = split[2].trim();
  } else {
    kind = classifyKind(text);
    story = text;
  }
  if (!story) return null;
  return { kind, story: story };
}

/** 拼最终标题：`MM/DD 类型：事件叙述`。 */
export function composeTitle(createdAt, { kind, story }) {
  const stamp = dateStamp(createdAt);
  const safeKind = TITLE_KINDS.includes(kind) ? kind : '开发';
  const safeStory = String(story ?? '').trim();
  return safeStory ? `${stamp} ${safeKind}：${safeStory}` : `${stamp} ${safeKind}`;
}

/**
 * 模型不可用时的兜底：用首条用户消息原话当叙述，按词边界截断（不切半截词）。
 */
export function fallbackStory(texts, maxChars = Infinity) {
  const head = cleanText(texts?.[0] ?? '')
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!head) return '新对话';
  if ([...head].length <= maxChars) return head;

  let out = '';
  for (const piece of head.split(' ')) {
    const next = out ? `${out} ${piece}` : piece;
    if ([...next].length <= maxChars) {
      out = next;
      continue;
    }
    if (!out) {
      const cut = [...piece].slice(0, maxChars).join('');
      const soft = cut.replace(/[和与及在为对把被就都也很更最要能会将从到用上下里中时个的了]*$/, '');
      out = soft.length >= 4 ? soft : cut;
    }
    break;
  }
  return out || truncate(head, maxChars);
}

/**
 * 该不该重写标题（长对话触发总结的判据）。
 * record: 上次生成记录 { generatedTitle, msgCount, userTurns, lastRewriteAt }
 * meta:   会话元信息 { title, messageCount }
 * 返回 { ok, reason }，reason ∈ first | growth | manual | owned-by-user | not-due | no-messages
 */
export function shouldRewrite({ record, meta, config, userTurns, force = false, now = Date.now() }) {
  const currentTitle = String(meta?.title ?? '');
  const generated = record?.generatedTitle;
  const autoOwned = !generated || generated === currentTitle || OWN_PREFIX.test(currentTitle);
  if (force) return { ok: true, reason: 'manual', autoOwned };
  if (!autoOwned) return { ok: false, reason: 'owned-by-user', autoOwned };
  if (!userTurns) return { ok: false, reason: 'no-messages', autoOwned };

  const grow = Number(meta?.messageCount ?? 0) - Number(record?.msgCount ?? 0);
  if (!generated) return { ok: true, reason: 'first', autoOwned, grow };

  const cooled = now - Number(record?.lastRewriteAt ?? 0) >= Number(config?.minIntervalSec ?? 0) * 1000;
  if (!cooled) return { ok: false, reason: 'not-due', autoOwned, grow };
  const turnGrow = Number(userTurns) - Number(record?.userTurns ?? 0);
  const messageHit = grow >= Number(config?.rewriteAfterMessages ?? 20);
  const turnHit = turnGrow >= Number(config?.rewriteAfterUserTurns ?? 5);
  if (!messageHit && !turnHit) return { ok: false, reason: 'not-due', autoOwned, grow, turnGrow };
  return { ok: true, reason: 'growth', autoOwned, grow, turnGrow };
}
