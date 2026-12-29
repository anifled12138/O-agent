import type { Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../../store.js';
import type { PluginCenter } from '../../plugin-center.js';

export interface TrackPluginExtensionContext {
  readonly pluginCenter: PluginCenter;
  readonly kernel: Microkernel;
  readonly store: HarnessStore;
  readonly vault: SecretVault;
  readonly runtimeHooks?: RuntimeHookRegistry;
  readonly runtimeKind: 'cloud' | 'local';
}

export type TrackPluginRegistrar = (ctx: TrackPluginExtensionContext) => void;
