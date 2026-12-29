/** Browser-safe session permissions, shared by the store, API and workbench. */
export const PERMISSION_PROFILES = ['workspace_auto', 'full_auto', 'ask_every_time'] as const;
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number];
export const DEFAULT_PERMISSION_PROFILE: PermissionProfile = 'workspace_auto';

export function isPermissionProfile(value: unknown): value is PermissionProfile {
  return PERMISSION_PROFILES.some(profile => profile === value);
}
