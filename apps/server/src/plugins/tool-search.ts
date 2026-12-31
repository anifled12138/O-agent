import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import { currentToolDiscovery, isCoreTool } from '@harness/runtime';

interface SearchPlugin {
  id: string;
  name: string;
  tools: string[];
}

const keywords: Record<string, string> = {
  manage_plugin: '插件管理 管理插件 plugin management manage plugins',
  recall_memory: '历史记忆 长期记忆 历史事实 历史决策 historical facts decisions preferences memory recall',
  web_fetch: '网页抓取 抓取网页 读取网页 fetch web page url http',
  browser_control: '浏览器控制 浏览器自动化 browser automation',
  spawn_subagent: '派生子代理 启动子代理 delegate spawn subagent',
};

export function createToolSearchPlugin(plugins: () => Iterable<SearchPlugin> = () => []): KernelPlugin {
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
        description: '按插件 ID、插件名、工具名或中英文关键词查找并激活返回的工具，下一轮可用。* 仅列出全部，可指定 activate。',
        inputSchema: {
          type: 'object',
          required: ['query'],
          additionalProperties: false,
          properties: {
            query: { type: 'string' },
            activate: { type: 'array', items: { type: 'string' }, description: '只激活指定工具名，[] 仅搜索' },
            limit: { type: 'integer', description: '可选，按名称排序后仅返回前 N 项' },
          },
        },
      }), async args => {
        const query = String(args.query).trim().toLowerCase();
        if (!query) throw new Error('query 不能为空，使用 * 列出全部工具');
        const run = currentToolDiscovery();
        const tools = (run?.tools ?? kernel.listActiveCapabilities()).filter(tool => !isCoreTool(tool))
          .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        // Resolve plugin labels against the lease only. Registry entries cannot grant access.
        const labels = new Map<string, string[]>();
        const pluginNames = new Map<string, string>();
        for (const plugin of plugins()) {
          pluginNames.set(plugin.id, plugin.name);
          for (const name of plugin.tools) labels.set(name, [plugin.id, plugin.name]);
        }
        const term = query.endsWith('*') ? query.slice(0, -1) : query;
        const exact = tools.find(tool => tool.name.toLowerCase() === query);
        const hits = exact ? [exact] : tools.filter(({ id, name, description, tags }) => {
          const family = name.startsWith('lsp_') ? '语言服务 代码诊断 language server'
            : name.startsWith('git_') ? '版本控制 版本管理 version control' : '';
          return [id, name, name.replaceAll('_', ' '), description, ...tags, ...tags.map(tag => pluginNames.get(tag) ?? ''),
            ...(labels.get(name) ?? []),
            Object.hasOwn(keywords, name) ? keywords[name] : '', family].some(text => text.toLowerCase().includes(term));
        });
        // Only an explicit caller preference bounds the result.
        if (args.limit !== undefined && (!Number.isInteger(args.limit) || Number(args.limit) < 1))
          throw new Error('limit 必须是正整数');
        const page = args.limit === undefined ? hits : hits.slice(0, Number(args.limit));
        const requested = args.activate as string[] | undefined;
        const selected = new Set(requested ?? (query === '*' ? [] : page.map(tool => tool.name)));
        const activated = tools.map(tool => tool.name).filter(name => selected.has(name));
        const matches = page.map(({ name, description, tags }) => ({
          name, description, tags, activated: selected.has(name) || !!run?.activated.has(name),
        }));
        return {
          output: { matches, total: hits.length, truncated: page.length < hits.length, activated },
          summary: `匹配 ${hits.length} 个工具，返回 ${matches.length} 个`,
        };
      });
    },
  };
}
