import type { TrackPluginExtensionContext } from './types.js';
import { memoryPlugin, L1_CORE_MEMORY_TOKEN_LIMIT } from '../memory.js';

export function registerTrack5MemoryPlugins(ctx: TrackPluginExtensionContext): void {
  ctx.pluginCenter.registerSpec({
    id: 'core:memory', name: '分层记忆与经验审核',
    description: `仅注入已置顶且生效的偏好和决策（上限 ${L1_CORE_MEMORY_TOKEN_LIMIT} tokens）。其他记忆按需召回，异步提炼的经验采纳后生效。`,
    category: 'runtime', defaultEnabled: true, tools: ['recall_memory'],
    factory: () => memoryPlugin(ctx),
  });
}
