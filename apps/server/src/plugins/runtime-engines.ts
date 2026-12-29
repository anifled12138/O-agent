import type { Microkernel } from '@harness/kernel';
import {
  createRuntimeStrategyRegistry,
  linearRuntimeStrategy,
  type AgentRuntimeStrategy,
  type RuntimeStrategyRegistryPort,
} from '@harness/runtime';
import type { RegisteredPluginSpec } from '../plugin-center.js';
import type { HarnessStore } from '../store.js';
import { runSmartDag } from './dag-runtime.js';

const setting = 'default_runtime_strategy';
// PluginCenter initializes the registry before mounting the zero-argument plugin specs.
const stores = new WeakMap<Microkernel, HarnessStore>();

export function runtimeRegistry(kernel: Microkernel, store: HarnessStore): RuntimeStrategyRegistryPort {
  const existing = kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry');
  if (existing) return existing;
  stores.set(kernel, store);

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

function dagRuntimeStrategy(store?: HarnessStore): AgentRuntimeStrategy {
  return {
    descriptor: {
      id: 'react-dag',
      name: 'DAG ReAct 引擎',
      description: '简单请求直接执行。有效多步计划按依赖最多并行三项，仅传递直接前序摘要，失败节点最多重试一次，保留已完成步骤。',
      capabilities: { streaming: true, parallelDag: true },
    },
    run(params) {
      const host = store ?? stores.get(params.kernel);
      if (!host) throw new Error('DAG runtime requires a session store');
      return runSmartDag(params, host);
    },
  };
}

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

export function runtimeEnginePlugins(store?: HarnessStore): RegisteredPluginSpec[] {
  return [
    runtimePlugin('core:runtime-linear', linearRuntimeStrategy),
    runtimePlugin('core:runtime-dag', dagRuntimeStrategy(store)),
  ];
}
