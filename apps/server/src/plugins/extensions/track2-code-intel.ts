import type { KernelPlugin, Microkernel } from '@harness/kernel';
import { registerRunTool } from '../meta-tools.js';

// Track 2 factories also provide services used by the Git and LSP routes. Decorate only
// capability registration, before publication, without changing the shared kernel or lease.
export function withDeferredTools(plugin: KernelPlugin): KernelPlugin {
  return {
    ...plugin,
    setup(kernel, scope) {
      const register: Microkernel['registerScopedCapability'] = (owner, contract, handler) => {
        // Only the main run has tool_search. Legacy subagent menus send every
        // eligible contract up front, even when its exposure is deferred.
        if (contract.name === 'lsp_hover' || contract.name === 'lsp_workspace_symbols') {
          return registerRunTool(kernel, owner, { ...contract, exposure: 'deferred' }, async (run, args, ctx, name) => {
            if (!run.remoteToolExecutor) return handler(args, ctx);
            const { output, summary } = await run.remoteToolExecutor(name, args);
            if (!output || typeof output !== 'object' || !('available' in output) || typeof output.available !== 'boolean') {
              throw Error('无效的远程语言服务响应');
            }
            return { output: { ...output }, summary };
          });
        }
        // Keep the offline map out of the five-result auto-activation group for "lsp".
        const tags = contract.name === 'repo_map' ? ['core', 'repo-map', 'ast'] : contract.tags;
        return kernel.registerScopedCapability(owner, { ...contract, tags, exposure: 'deferred' }, handler);
      };
      const view = new Proxy(kernel, {
        get(target, key) {
          if (key === 'registerScopedCapability') return register;
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      return plugin.setup(view, scope);
    },
  };
}
