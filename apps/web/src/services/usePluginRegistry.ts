import { useCallback, useRef, useState } from 'react';
import type { PluginOperationView, PluginRegistryItemView as Item } from '@harness/api-contracts';
import { apiFetch, fetchDomain, type DomainResult } from './httpClient';

const base = '/api/v2/plugin-registry';
type Action = 'fork' | 'override' | 'restore_system' | 'enable' | 'disable' | 'deprecate';

export function canOverride(system: Item, fork: Item) {
  return system.replaceable && fork.kind === 'bundle' && fork.origin === 'custom' &&
    fork.forkOf === system.id && ['installed', 'enabled', 'disabled'].includes(fork.lifecycle);
}

export function usePluginRegistry(onRefresh: () => Promise<void>) {
  const [registry, setRegistry] = useState<DomainResult<Item[]>>();
  const latest = useRef(0);
  const refreshRegistry = useCallback(async () => {
    const request = ++latest.current;
    const result = await fetchDomain(async () => {
      const { items } = await apiFetch<{ items: Item[] }>(base, { cache: 'no-store' });
      return items;
    }, []);
    if (latest.current === request) setRegistry(result);
    return result;
  }, []);

  async function operate(target: Item, action: Action, overrideBundleId?: string) {
    const expectedGeneration = target.generation;
    const response = await apiFetch<{ operation: PluginOperationView; plugin: Item }>(
      base + '/' + encodeURIComponent(target.id) + '/operations', {
        method: 'POST', body: JSON.stringify({ action, expectedGeneration, overrideBundleId }),
      },
    ).then(value => ({ value }), (error: unknown) => ({ error }));
    // Even a conflict or rollback can invalidate the displayed generation and runtime.
    const [result] = await Promise.all([refreshRegistry(), onRefresh()]).catch(error => {
      if ('error' in response) throw new Error([response.error, error].join(' / '));
      throw error;
    });
    if ('error' in response) throw response.error;
    if (result.source !== 'live') throw new Error(result.error);
    const { operation, plugin } = response.value;
    const current = result.data.find(item => item.id === target.id);
    const returned = result.data.find(item => item.id === plugin.id);
    if (operation.status !== 'succeeded' || operation.pluginId !== target.id || operation.action !== action ||
        !current || current.generation !== operation.resultingGeneration || !returned) {
      throw new Error(operation.error ?? '无法确认插件操作结果，请刷新后检查');
    }
    if (action === 'fork') {
      if (returned.forkOf !== target.id || returned.origin !== 'custom' ||
          returned.lifecycle !== 'installed' || returned.runtime.state !== 'unmounted') {
        throw new Error('未能确认派生副本');
      }
      return;
    }
    const enabled = action !== 'deprecate' && action !== 'disable';
    const binding = action === 'restore_system' ? undefined :
      action === 'override' ? overrideBundleId : target.overrideBundleId;
    const implementation = binding ? result.data.find(item => item.id === binding) : current;
    if (target.overrideBundleId && target.overrideBundleId !== binding) {
      const previous = result.data.find(item => item.id === target.overrideBundleId);
      if (previous?.lifecycle !== 'disabled' || previous.runtime.state !== 'unmounted') {
        throw new Error('未能确认原覆盖副本已停用');
      }
    }
    if (returned.id !== current.id || current.generation <= expectedGeneration ||
        current.overrideBundleId !== binding || current.hasUserOverride !== Boolean(binding) ||
        current.lifecycle !== (enabled ? 'enabled' : action === 'disable' ? 'disabled' : 'deprecated') ||
        current.desiredState !== (enabled ? 'enabled' : 'disabled') ||
        current.runtime.state !== (enabled ? 'mounted' : 'unmounted') ||
        !implementation || implementation.runtime.state !== current.runtime.state ||
        (enabled && current.appliedVersion !== implementation.version)) {
      throw new Error(current.health.lastError ?? '插件运行状态与请求不符，请刷新后检查');
    }
  }

  return { registry, refreshRegistry, operate };
}
