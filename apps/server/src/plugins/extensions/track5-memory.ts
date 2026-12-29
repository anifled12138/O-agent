import type { TrackPluginExtensionContext } from './types.js';
import { memoryPlugin, MEMORY_TOKEN_LIMIT } from '../memory.js';

export function registerTrack5MemoryPlugins(ctx: TrackPluginExtensionContext): void {
  ctx.pluginCenter.registerSpec({
    id: 'core:memory', name: '分层记忆与经验审核',
    description: `注入已启用的用户、项目和会话记忆（运行时估算上限 ${MEMORY_TOKEN_LIMIT} tokens）。完成任务后异步提炼经验，仅采纳后生效。`,
    category: 'runtime', defaultEnabled: true, tools: [],
    factory: () => memoryPlugin(ctx),
  });
}
