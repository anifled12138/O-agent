import { afterAll, beforeAll, expect, it } from 'vitest';
import { makeCoreContract, Microkernel } from '@harness/kernel';
import { createToolSearchPlugin } from '../src/plugins/tool-search.js';

const aliases = [
  ['搜索 网页', 'web_search'],
  ['表格 pdf', 'extract_pdf'],
  ['image 图片识别', 'read_image'],
  ['heartbeat 定期检查', 'manage_heartbeat'],
  ['diagnose 故障排查', 'diagnose_capabilities'],
  ['repair 自愈', 'heal_capability'],
  ['commitments 跟进', 'manage_promises'],
  ['schedule 定时任务', 'create_automation'],
  ['build 新增工具', 'create_tool'],
  ['edit 修改工具', 'update_tool'],
  ['directory 列出文件', 'list_files'],
  ['source 源码检索', 'search_code'],
];
const kernel = new Microkernel('search');
const names = ['recall_memory', 'git_status', 'git_diff', 'browser_control', ...aliases.map(([, name]) => name)];

beforeAll(async () => {
  await kernel.mountPlugin({
    id: 'fixture', name: 'Fixture',
    setup(host, scope) {
      for (const name of names) {
        host.registerScopedCapability(scope, makeCoreContract({
          id: 'fixture.' + name, name, pluginId: 'fixture', exposure: 'deferred', effectClass: 'read_only',
          description: name === 'git_status' ? 'Check working tree before git_diff' : 'Fixture',
          tags: name === 'git_status' ? ['工作区', 'changes'] : [],
          inputSchema: { type: 'object' },
        }), async () => { throw new Error('Search must not execute a discovered tool'); });
      }
    },
  });
  await kernel.mountPlugin(createToolSearchPlugin(() => [
    { id: 'changes', name: '变更记录', tools: [] },
    { id: 'docs', name: '文档处理', tools: ['extract_pdf'] },
  ]));
});

afterAll(async () => { await kernel.shutdown(); });

async function search(query: string, options: { activate?: string[]; limit?: number } = {}) {
  const lease = kernel.acquireLease();
  try {
    return (await lease.invoke('tool_search', { query, ...options }, {
      taskId: 'search', sessionId: 'search', workspaceDir: process.cwd(),
      nodeId: 'search', runtimeId: 'search', toolCallId: 'search',
    })).output;
  } finally {
    await lease.release();
  }
}

it.each([
  ...aliases,
  ['browser screenshot', 'browser_control'],
  ['memory historical', 'recall_memory'],
  ['  WORK*\t  stat*  ', 'git_status'],
  ['版本 工作区', 'git_status'],
  ['变更记录 status', 'git_status'],
  ['文档处理 tables', 'extract_pdf'],
  ['GIT_DIFF', 'git_diff'],
])('finds %s and activates only %s', async (query, name) => {
  expect(await search(query)).toMatchObject({
    matches: [{ name, activated: true }], total: 1, activated: [name], truncated: false,
  });
});

it('requires all terms on the same tool', async () => {
  expect(await search('browser historical')).toEqual({ matches: [], total: 0, activated: [], truncated: false });
});

it('sorts family matches before limiting results and activation', async () => {
  expect(await search('git 版本', { limit: 1 })).toMatchObject({
    matches: [{ name: 'git_diff', activated: true }], total: 2, activated: ['git_diff'], truncated: true,
  });
  expect((await search('git_*')).activated).toEqual(['git_diff', 'git_status']);
});

it('lists all deferred tools on wildcard and activates only explicit names', async () => {
  const all = await search('*');
  expect(all).toMatchObject({
    total: names.length, truncated: false, activated: [],
    matches: [...names].sort().map(name => ({ name, activated: false })),
  });
  expect(await search('*', { activate: [] })).toEqual(all);
  expect(await search('*', { activate: ['git_status', 'missing', 'git_status'] })).toMatchObject({
    activated: ['git_status'],
    matches: [...names].sort().map(name => ({ name, activated: name === 'git_status' })),
  });
  expect(await search('git 版本', { activate: [] })).toMatchObject({ total: 2, activated: [] });
});

it.each([0, -1, 1.5])('rejects invalid limit %s', async limit => {
  await expect(search('*', { limit })).rejects.toThrow(/limit/);
});
