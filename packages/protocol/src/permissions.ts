/** Browser-safe session permissions, shared by the store, API and workbench. */
export const PERMISSION_PROFILES = ['workspace_auto', 'full_auto', 'ask_every_time'] as const;
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number];
export const DEFAULT_PERMISSION_PROFILE: PermissionProfile = 'workspace_auto';

export const SANDBOX_MODES = ['host', 'bwrap', 'docker'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export interface ApprovalPolicyOptions {
  /** Guard O-Agent's own .master.key and harness.db even in full_auto (default true). */
  protectVaultFiles?: boolean;
}

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return PERMISSION_PROFILES.some(profile => profile === value);
}
