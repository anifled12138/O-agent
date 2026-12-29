import { Shield, ShieldAlert } from 'lucide-react';
import { PERMISSION_PROFILES, permissionLabels, permissionDescriptions, type PermissionProfile } from '../api';

export function PermissionSelector({ value, onChange }: {
  value: PermissionProfile;
  onChange: (profile: PermissionProfile) => void;
}) {
  const full = value === 'full_auto';
  const Icon = full ? ShieldAlert : Shield;
  return (
    <div className={`inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2 py-1 text-xs ${
      full ? 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
        : 'bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300'
    }`}>
      <label className="inline-flex items-center gap-1">
        <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <select
          aria-label="权限策略"
          title={permissionDescriptions[value]}
          value={value}
          onChange={e => onChange(e.target.value as PermissionProfile)}
          className="bg-transparent text-xs cursor-pointer"
        >
          {PERMISSION_PROFILES.map(profile => (
            <option key={profile} value={profile} className="bg-white text-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">
              {permissionLabels[profile]}
            </option>
          ))}
        </select>
      </label>
      {full && <span role="status" className="text-[11px]">{permissionDescriptions[value]}</span>}
    </div>
  );
}
