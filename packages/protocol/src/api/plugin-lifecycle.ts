/**
 * Browser-safe Plugin Lifecycle, Version Governance & Settings Schema contracts (Phase 2 — Track 9).
 * Zero `node:*` imports allowed.
 */

import type { PluginUiPermission } from './ui-plugins.js';

export type PluginSettingFieldType = 'string' | 'number' | 'boolean' | 'enum' | 'secret';

export interface PluginSettingFieldSchema {
  key: string;
  label: string;
  type: PluginSettingFieldType;
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
  options?: Array<{ label: string; value: string }>;
  min?: number;
  max?: number;
  placeholder?: string;
}

export type PluginVersionStatus =
  | 'active'
  | 'archived'
  | 'pending_approval'
  | 'incompatible'
  | 'quarantined';

export interface PluginVersionRecord {
  pluginId: string;
  version: string;
  digestSha256: string;
  engineVersion?: string;
  status: PluginVersionStatus;
  installedAt: string;
  isActive: boolean;
  changelog?: string;
  incompatibleReason?: string;
}

export interface PluginPermissionDiff {
  hasEscalation: boolean;
  addedFsReadPaths: string[];
  addedFsWritePaths: string[];
  addedNetHttpsHosts: string[];
  addedSecretNames: string[];
  tierUpgrades: Array<{ toolName: string; from: string; to: string }>;
  addedUiPermissions: Array<{ panelId: string; permissions: PluginUiPermission[] }>;
  summary: string;
}

export interface PluginUpgradePreview {
  pluginId: string;
  pluginName: string;
  currentVersion?: string;
  targetVersion: string;
  compatible: boolean;
  incompatibleReason?: string;
  permissionDiff: PluginPermissionDiff;
  requiresApproval: boolean;
}

export interface PluginPublicSettingsView {
  pluginId: string;
  schema: PluginSettingFieldSchema[];
  values: Record<string, string | number | boolean>;
  /** For `secret` fields, maps field key -> masked hint (or empty string if unset). Never returns plaintext. */
  secretHints: Record<string, { configured: boolean; hint?: string }>;
  updatedAt?: string;
}

export interface PluginKvItem {
  key: string;
  value: unknown;
  byteSize: number;
  updatedAt: string;
}

export interface PluginBundleLifecycleSummary {
  id: string;
  name: string;
  activeVersion: string;
  engineVersion?: string;
  compatible: boolean;
  incompatibleReason?: string;
  pendingUpgrade?: {
    version: string;
    permissionDiff: PluginPermissionDiff;
    installedAt: string;
  };
  versions: PluginVersionRecord[];
  hasSettingsSchema: boolean;
  kvBytesUsed: number;
  kvQuotaBytes: number;
}
