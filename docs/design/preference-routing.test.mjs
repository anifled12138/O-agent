// Offline policy comparison, not a production decision rule. Build the server first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '../../apps/server/dist/store-memory.js';

// The two learned texts are from the earlier live replay. The applicability
// descriptions below are proposed metadata, not observations about this user.
const profiles = [
  { name: '界面去重', text: '当界面已有等价的状态提示或入口时，应移除重复控件，避免界面冗余。',
    scenes: ['页面', '侧边栏', '界面', '工具栏', '菜单', '面板'],
    decisions: ['设计', '布局', '保留', '怎么放', '放哪些', '放什么', '调整', '显示'],
    avoid: ['翻译', '培训', '照原样', '不要改'] },
  { name: 'AI任务验收', text: '验收 AI 完成的任务时，应以实际效果为准，确认其工作确实有用。',
    scenes: ['发版', '上线', '交付', '验收', '修复', '功能'],
    decisions: ['检查', '验证', '验收', '确认', '测试', '做什么', '准备'],
    avoid: ['翻译', '解释术语', '只改文案'] },
];

// Synthetic labels fixed for comparison. No inference provider is contacted.
const cases = [
  ['资料库页面有文件夹树，顶部放哪些内容？', ['界面去重']],
  ['新人培训，必须保留教程与状态。页面怎么布局？', []],
  ['自动整理下载目录的功能已经开发完了。发版前做什么？', ['AI任务验收']],
  ['继续', []],
  ['将“界面状态提示”翻译成英文。', []],
  ['菜单和工具栏都有保存入口，要保留哪一个？', ['界面去重']],
  ['检查这段代码的时间复杂度。', []],
  ['上线前怎么确认导出结果可信？', ['AI任务验收']],
  ['数据库写入重复记录时怎样保证幂等？', []],
  ['同一个开关在两个地方出现，留哪处合适？', ['界面去重']],
  ['这个补丁声称搞定了，我如何知道它真能用？', ['AI任务验收']],
  ['只改文案，把“验收”换成“检查”。', []],
  ['解释工具栏的显示原理。', []],
  ['设计侧边栏布局，并给出上线前的测试方案。', ['界面去重', 'AI任务验收']],
];

function index(expanded) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY)');
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY, session_id TEXT, user_prompt TEXT)');
  const memory = new MemoryStore(db);
  const cards = new Map();
  for (const p of profiles) {
    const card = memory.learnInteraction(p.name, p.text, 'fixture', 'fixture',
      { model: 'offline', messageIds: [], quoteDigests: [], ...(expanded && { policy: { active: {
        scenes: p.scenes, decisions: p.decisions, avoid: p.avoid,
      } } }) });
    cards.set(card.id, p);
  }
  return { db, contextual: q => memory.interactionCandidates(q).map(c => cards.get(c.id)), search(query) {
    return memory.recall({ query, scope: 'user' }).items.map(item => cards.get(item.id));
  } };
}

function score(route) {
  let correct = 0, wrong = 0, missed = 0;
  const errors = [];
  for (const [query, expected] of cases) {
    const loaded = route(query).map(p => p.name);
    for (const name of loaded) {
      if (expected.includes(name)) correct++;
      else { wrong++; errors.push(['extra', query, name]); }
    }
    for (const name of expected) if (!loaded.includes(name)) {
      missed++; errors.push(['miss', query, name]);
    }
  }
  return { correct, wrong, missed, errors };
}

test('compare identical questions against the two prior learned preferences', () => {
  const plain = index(false), expanded = index(true);
  try {
    const scores = {
      always: score(() => profiles),
      hybrid: score(plain.search),
      labels: score(expanded.search),
      contextual: score(expanded.contextual),
    };
    console.table(Object.fromEntries(Object.entries(scores).map(([k, {errors, ...counts}]) => [k, counts])));
    console.log('Contextual errors', scores.contextual.errors);
    for (const s of Object.values(scores)) {
      assert.equal(s.correct + s.missed, cases.flatMap(([, wanted]) => wanted).length);
      assert.equal(s.wrong + s.missed, s.errors.length);
    }
    assert.ok(scores.contextual.wrong < scores.always.wrong);
    assert.ok(scores.contextual.correct > 0);
  } finally { plain.db.close(); expanded.db.close(); }
});
