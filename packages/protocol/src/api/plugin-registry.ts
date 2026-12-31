export type PluginOrigin = 'system' | 'custom';
export type PluginLifecycle = 'draft' | 'installed' | 'enabled' | 'disabled' | 'degraded' | 'deprecated' | 'uninstalled';
export type PluginRuntimeState = 'mounted' | 'suspended' | 'unmounted' | 'failed';

export interface PluginRevisionView {
  id: string;
  pluginId: string;
  version: string;
  digestSha256: string;
  origin: PluginOrigin;
  status: string;
  createdAt: string;
  summary?: string;
  parentVersion?: string;
  sourceKind: 'builtin' | 'bundle' | 'client_extension';
}

export interface PluginHealthView {
  status: 'healthy' | 'degraded' | 'error';
  lastError?: string;
  errorCount: number;
  updatedAt: string;
}

export interface PluginRegistryItemView {
  id: string;
  origin: PluginOrigin;
  kind: 'substrate' | 'bundle' | 'client_extension';
  name: string;
  description: string;
  category: string;
  version: string;
  desiredVersion?: string;
  appliedVersion?: string;
  desiredState: 'enabled' | 'disabled' | 'uninstalled';
  lifecycle: PluginLifecycle;
  generation: number;
  runtime: { state: PluginRuntimeState; epoch?: number; appliedDigest?: string };
  health: PluginHealthView;
  tools: string[];
  requires: string[];
  configurable: boolean;
  replaceable: boolean;
  hasUserOverride: boolean;
  overrideBundleId?: string;
  forkOf?: string;
  revisionCount: number;
}

export interface PluginOperationInput {
  action: 'enable' | 'disable' | 'reload' | 'rollback' | 'deprecate' | 'uninstall' | 'fork' | 'override' | 'restore_system';
  targetVersion?: string;
  overrideBundleId?: string;
  expectedGeneration?: number;
  forkName?: string;
  sourceFiles?: Record<string, string>;
}

export interface PluginOperationView {
  id: string;
  pluginId: string;
  action: string;
  status: 'pending' | 'succeeded' | 'failed' | 'rolled_back';
  expectedGeneration?: number;
  resultingGeneration?: number;
  error?: string;
  createdAt: string;
  completedAt?: string;
}
