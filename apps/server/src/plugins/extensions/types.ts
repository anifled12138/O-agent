import type { Microkernel } from '@harness/kernel';
import type { SecretVault } from '@harness/provider';
import type { RuntimeHookRegistry } from '@harness/runtime';
import type { ApprovalBroker } from '../../approval.js';
import type { InteractionBroker } from '../../interaction.js';
import type { PluginBundleManager } from '../../plugin-bundle.js';
import type { HarnessStore } from '../../store.js';
import type { PluginCenter } from '../../plugin-center.js';

export interface TrackPluginExtensionContext {
  readonly pluginCenter: PluginCenter;
  readonly kernel: Microkernel;
  readonly store: HarnessStore;
  readonly vault: SecretVault;
  readonly runtimeHooks?: RuntimeHookRegistry;
  readonly runtimeKind: 'cloud' | 'local';
  readonly pluginBundleManager?: PluginBundleManager;
  readonly approvalBroker?: ApprovalBroker;
  readonly interactionBroker?: InteractionBroker;
  readonly dataDir?: string;
}

export type TrackPluginRegistrar = (ctx: TrackPluginExtensionContext) => void;
