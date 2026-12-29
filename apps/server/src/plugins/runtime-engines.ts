import type { Microkernel } from '@harness/kernel';
import {
  createRuntimeStrategyRegistry,
  linearRuntimeStrategy,
  type AgentRuntimeStrategy,
  type RuntimeStrategyRegistryPort,
} from '@harness/runtime';
import type { RegisteredPluginSpec } from '../plugin-center.js';
import type { HarnessStore } from '../store.js';

const setting = 'default_runtime_strategy';

export function runtimeRegistry(kernel: Microkernel, store: HarnessStore): RuntimeStrategyRegistryPort {
  const existing = kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry');
  if (existing) return existing;

  const strategies = createRuntimeStrategyRegistry();
  // Keep the preference even when its provider is disabled or has yet to mount after a restart.
  const getDefaultId = () => store.getSetting<string>(setting, linearRuntimeStrategy.descriptor.id);
  const registry: RuntimeStrategyRegistryPort = {
    ...strategies,
    register(strategy) {
      const scope = kernel.currentPluginScope ?? kernel.rootScope;
      if (scope.isDisposed) throw new Error('Cannot register a runtime in a disposed scope');
      const unregister = strategies.register(strategy);
      scope.beforeDispose(unregister);
      return unregister;
    },
    getDefaultId,
    resolve: (id = getDefaultId()) => strategies.resolve(id),
    setDefaultId(id) {
      strategies.resolve(id);
      store.withSessionWrite(() => {
        store.setSetting(setting, id);
        if (store.getSetting<string | null>(setting, null) !== id) {
          throw new Error('默认运行时策略写入校验失败');
        }
      });
    },
  };
  kernel.provideService(kernel.rootScope, 'runtime.registry', registry);
  return registry;
}

const dagRuntimeStrategy: AgentRuntimeStrategy = {
  descriptor: {
    id: 'react-dag',
    name: 'DAG ReAct 引擎',
    description: '委派给标准 ReAct 循环执行多步计划，仅并行执行允许免审批的安全只读工具批次。',
    capabilities: { streaming: true, parallelDag: false },
  },
  run: params => linearRuntimeStrategy.run({
    ...params, runtimeStrategyId: params.runtimeStrategyId ?? dagRuntimeStrategy.descriptor.id,
  }),
};

function runtimePlugin(id: string, strategy: AgentRuntimeStrategy): RegisteredPluginSpec {
  const { name, description } = strategy.descriptor;
  return {
    id, name, description, category: 'runtime', defaultEnabled: true, tools: [],
    factory: () => ({
      id, name,
      setup(kernel) {
        kernel.services.require<RuntimeStrategyRegistryPort>('runtime.registry').register(strategy);
      },
    }),
  };
}

export function runtimeEnginePlugins(): RegisteredPluginSpec[] {
  return [
    runtimePlugin('core:runtime-linear', linearRuntimeStrategy),
    runtimePlugin('core:runtime-dag', dagRuntimeStrategy),
  ];
}
