import type { KernelPlugin, Microkernel } from '@harness/kernel';

// Track 2 factories also provide services used by the Git and LSP routes. Decorate only
// capability registration, before publication, without changing the shared kernel or lease.
export function withDeferredTools(plugin: KernelPlugin): KernelPlugin {
  return {
    ...plugin,
    setup(kernel, scope) {
      const register: Microkernel['registerScopedCapability'] = (owner, contract, handler) =>
        kernel.registerScopedCapability(owner, { ...contract, exposure: 'deferred' }, handler);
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
