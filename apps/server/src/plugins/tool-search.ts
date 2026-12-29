import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import { currentToolDiscovery, isCoreTool } from '@harness/runtime';

export function createToolSearchPlugin(): KernelPlugin {
  const pluginId = 'core:tool-search';
  return {
    id: pluginId,
    name: '按需发现工具',
    setup(kernel, scope) {
      kernel.registerScopedCapability(scope, makeCoreContract({
        pluginId,
        id: 'core.tool_search',
        name: 'tool_search',
        exposure: 'core',
        effectClass: 'read_only',
        tags: ['core', pluginId, 'run-bound'],
        description: '按名称、描述或标签查找更多工具（* 列全部，默认 15 条）。命中 ≤5 个自动激活，下一轮可用。',
        inputSchema: {
          type: 'object',
          required: ['query'],
          additionalProperties: false,
          properties: {
            query: { type: 'string' },
            activate: { type: 'array', items: { type: 'string' }, description: '只激活指定工具名，[] 仅搜索' },
            limit: { type: 'integer' },
          },
        },
      }), async args => {
        const query = String(args.query).trim().toLowerCase();
        if (!query) throw new Error('query 不能为空，使用 * 列出全部工具');
        const limit = Math.max(1, Number(args.limit ?? 15));
        const run = currentToolDiscovery();
        const tools = (run?.tools ?? kernel.listActiveCapabilities()).filter(tool => !isCoreTool(tool));
        const hits = tools.filter(({ name, description, tags }) =>
          query === '*' || [name, description, ...tags].some(text => text.toLowerCase().includes(query)));
        const page = hits.slice(0, limit);
        const requested = args.activate as string[] | undefined;
        const names = new Set(tools.map(tool => tool.name));
        const activated = requested
          ? [...new Set(requested)].filter(name => names.has(name))
          : hits.length <= 5 ? page.map(tool => tool.name) : [];
        const matches = page.map(({ name, description, tags }) => ({
          name, description, tags, activated: activated.includes(name) || !!run?.activated.has(name),
        }));
        return {
          output: { matches, total: hits.length, truncated: page.length < hits.length, activated },
          summary: `匹配 ${hits.length} 个工具，返回 ${matches.length} 个`,
        };
      });
    },
  };
}
