import type { AgentRuntimeStrategy, RuntimeStrategyRegistryPort } from './ports.js';
import { linearRuntimeStrategy } from './runner.js';

/** The preference may precede plugin setup. Only mounted strategies are executable. */
export function createRuntimeStrategyRegistry(
  defaultId = linearRuntimeStrategy.descriptor.id,
): RuntimeStrategyRegistryPort {
  const strategies = new Map<string, AgentRuntimeStrategy>();
  const resolve = (id = defaultId) => {
    const strategy = strategies.get(id);
    if (!strategy) throw new Error(`Runtime strategy not registered: ${id}`);
    return strategy;
  };
  return {
    register(strategy) {
      const { id } = strategy.descriptor;
      if (!id || id.trim() !== id || typeof strategy.run !== 'function') {
        throw new Error(`Invalid runtime strategy: ${id}`);
      }
      if (strategies.has(id)) throw new Error(`Runtime strategy already registered: ${id}`);
      strategies.set(id, strategy);
      let active = true;
      return () => {
        if (active) strategies.delete(id);
        active = false;
      };
    },
    get: id => strategies.get(id),
    list: () => Array.from(strategies.values(), strategy => structuredClone(strategy.descriptor)),
    resolve,
    getDefaultId: () => defaultId,
    setDefaultId(id) {
      resolve(id);
      defaultId = id;
    },
  };
}
