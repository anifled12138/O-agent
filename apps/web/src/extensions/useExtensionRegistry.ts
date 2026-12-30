import { useSyncExternalStore } from 'react';
import { extensionRuntime } from './runtime';

export function useExtensionRegistry() {
  return useSyncExternalStore(
    extensionRuntime.registry.subscribe,
    extensionRuntime.registry.getSnapshot,
    extensionRuntime.registry.getSnapshot,
  );
}
