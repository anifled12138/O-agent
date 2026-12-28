import type { KernelPlugin } from './microkernel.js';
import { createWorkspaceFsPlugin } from './plugins/workspace-fs.js';
import { createTerminalPlugin } from './plugins/terminal.js';

/** Compatibility registration for DAG and sync clients. Use the same guarded handlers. */
export function createCoreToolsPlugin(): KernelPlugin {
  return {
    id: 'builtin.core-tools',
    name: 'Core Workspace Tools',
    async setup(kernel, scope) {
      await createWorkspaceFsPlugin({ includeLegacyAlias: true }).setup(kernel, scope);
      await createTerminalPlugin().setup(kernel, scope);
    },
  };
}
