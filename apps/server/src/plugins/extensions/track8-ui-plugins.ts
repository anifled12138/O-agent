import { makeCoreContract } from '@harness/kernel';
import type { TrackPluginExtensionContext } from './types.js';
import { installUiBundle } from '../ui-plugin-install.js';

const id = 'core:ui-plugin-host';
const create = 'create_ui_plugin_bundle';
const update = 'update_ui_plugin_ui';

export function registerTrack8UiPlugins(ctx: TrackPluginExtensionContext): void {
  const { pluginBundleManager: manager, pluginCenter } = ctx;
  if (!manager) return;
  pluginCenter.registerSpec({
    id,
    name: '动态 UI 插件宿主',
    category: 'runtime',
    defaultEnabled: true,
    tools: [create, update],
    description: '按会话权限创建带界面的插件包或更新其面板，执行源码审计、热挂载和回读验证。',
    factory: () => ({
      id,
      name: '动态 UI 插件宿主',
      setup(kernel, scope) {
        kernel.getService<(owner: typeof scope) => void>('extensions.registerTool')?.(scope);
        const files = {
          type: 'object' as const,
          description: '相对 POSIX 路径到 UTF-8 字符串的映射。单文件最大 512 KiB，含清单总计最大 2 MiB。',
        };
        for (const name of [create, update]) {
          const creating = name === create;
          const contract = makeCoreContract({
            id: 'core.' + name,
            name,
            pluginId: id,
            effectClass: 'compensatable',
            description: creating
              ? '按会话权限导入新 v2 插件。manifest 包含 id/name/version/description、可选 tools（name/description/entry/tier=L1_FRAGMENT 或 L3_RELEASE）及 uiPanels。面板需 id/title/slot/permissions，sandbox_html 使用 ui/*.html，declarative 使用 declarativeSchema。HTML 可加载 /plugin-ui-sdk/bridge.js 和 /plugin-ui-sdk/theme.css，禁止外链脚本和嵌套框架。'
              : '按会话权限更新已挂载插件的 UI。传 pluginId 与 files（只合并 ui/ 文件）或 uiPanels（完整替换面板数组），可选指定新 SemVer version（未提供时自动递增补丁版本号以保留不可变历史归档）。保留现有工具，失败自动回滚到上一已验证版本。',
            inputSchema: creating
              ? {
                  type: 'object',
                  required: ['manifest', 'files'],
                  additionalProperties: false,
                  properties: { manifest: { type: 'object' }, files },
                }
              : {
                  type: 'object',
                  required: ['pluginId'],
                  additionalProperties: false,
                  properties: {
                    pluginId: { type: 'string' },
                    version: { type: 'string', description: '可选的新 SemVer 版本号；省略时自动递增补丁版本。' },
                    files,
                    uiPanels: { type: 'array', items: { type: 'object' } },
                  },
                },
          });
          kernel.registerScopedCapability(scope, contract, async (args, call) => {
            const bundle = await installUiBundle(manager, kernel, args, creating, call.signal);
            return {
              output: {
                ok: true,
                pluginId: bundle.id,
                version: bundle.version,
                lifecycleState: bundle.lifecycleState,
                tools: bundle.tools,
                uiPanels: bundle.uiPanels,
                epoch: kernel.currentEpoch,
              },
              summary: '已挂载并验证插件 ' + bundle.id + '，面板数 ' + bundle.uiPanels.length,
            };
          });
        }
      },
    }),
  });
}
