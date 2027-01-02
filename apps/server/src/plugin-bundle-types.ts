import type { CapabilityContract, ClientExtensionManifestSpec, PermissionManifest, PluginSettingFieldSchema, PluginUiPanelSpec } from '@harness/protocol';
import type { PluginLifecycleState } from '@harness/kernel';
import type { StoredCustomTool } from './store.js';
import type { WorkspacePresetScript } from './plugins/trace-crystallizer.js';

export interface PluginBundleToolSpec {
  name: string;
  description: string;
  entry: string;
  tier?: StoredCustomTool['tier'];
  sampleInput?: Record<string, unknown>;
  permissions?: Partial<PermissionManifest>;
  inputSchema?: CapabilityContract['inputSchema'];
  effectClass?: CapabilityContract['effectClass'];
}

export interface PluginBundleManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  apiVersion?: 1 | 2;
  engineVersion?: string;
  changelog?: string;
  /** Plugin IDs, service:name, or plugin@range (space-separated SemVer AND). */
  requires?: string[];
  tools?: PluginBundleToolSpec[];
  skills?: string[];
  presetsFile?: string;
  client?: ClientExtensionManifestSpec;
  uiPanels?: PluginUiPanelSpec[];
  /** L3 receives frozen input.settings / broker.settings. Secrets require a secretNames grant. */
  settingsSchema?: PluginSettingFieldSchema[];
}

export interface PortablePluginBundlePackage {
  format: 'o-agent-plugin-bundle/v1' | 'o-agent-plugin-bundle/v2';
  exportedAt: string;
  manifest: PluginBundleManifest;
  /** Map of relative posix file path -> UTF-8 file content (excluding plugin.json which is in `manifest`). */
  files: Record<string, string>;
}

export interface LoadedPluginBundleView {
  id: string;
  name: string;
  version: string;
  apiVersion: 1 | 2;
  engineVersion?: string;
  description: string;
  author?: string;
  sourceDir: string;
  requires: string[];
  enabled: boolean;
  lifecycleState: PluginLifecycleState;
  tools: string[];
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetScript[];
  client?: ClientExtensionManifestSpec;
  uiPanels: PluginUiPanelSpec[];
  settingsSchema: PluginSettingFieldSchema[];
  error?: string;
}

export type PluginBundleChangeEvent = {
  kind: 'loaded' | 'toggled' | 'deleted' | 'upgraded' | 'rolled_back';
  pluginId: string;
  version?: string;
};

export interface InternalBundleRecord {
  manifest: PluginBundleManifest;
  sourceDir: string;
  toolSources: Array<{ spec: PluginBundleToolSpec; sourceCode: string; permissions: PermissionManifest }>;
  skills: Array<{ name: string; content: string; relPath: string }>;
  presets: WorkspacePresetScript[];
  error?: string;
}

export interface BundleDraft {
  id?: string;
  pluginId?: string;
  version?: string;
  name?: string;
  description?: string;
  sourceCode?: string;
  tier?: PluginBundleToolSpec['tier'];
  sampleInput?: Record<string, unknown>;
  permissions?: Partial<PermissionManifest>;
  manifest?: PluginBundleManifest;
  files?: Record<string, string>;
  bundle?: PortablePluginBundlePackage;
}
