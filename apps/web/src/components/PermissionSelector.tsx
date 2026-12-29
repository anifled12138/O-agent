import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from 'lucide-react';
import {
  PERMISSION_PROFILES,
  permissionDescriptions,
  permissionLabels,
  type PermissionProfile,
} from '../api';

function profileIcon(profile: PermissionProfile) {
  if (profile === 'full_auto') return ShieldAlert;
  if (profile === 'workspace_auto') return ShieldCheck;
  return Shield;
}

const SHORT_LABELS: Record<PermissionProfile, string> = {
  workspace_auto: '工作区自动',
  full_auto: '完全免审',
  ask_every_time: '每次确认',
};

export function PermissionSelector({
  value,
  onChange,
}: {
  value: PermissionProfile;
  onChange: (profile: PermissionProfile) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const full = value === 'full_auto';
  const Icon = profileIcon(value);

  useEffect(() => {
    if (!open) return;
    function onDocMouseDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label="权限策略"
        aria-expanded={open}
        data-profile={value}
        title={`${permissionLabels[value]} — ${permissionDescriptions[value]}`}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium transition ${
          full
            ? 'bg-amber-500/10 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/25 hover:bg-amber-500/15 dark:hover:bg-amber-500/20'
            : open
              ? 'bg-zinc-200/90 dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100'
              : 'bg-zinc-100/90 dark:bg-zinc-800/90 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-200/70 dark:hover:bg-zinc-700/80'
        }`}
      >
        <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>{SHORT_LABELS[value]}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="选择权限策略"
          className="absolute bottom-full left-0 mb-2 z-40 w-[290px] max-w-[calc(100vw-2rem)] rounded-2xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-2xl p-1.5 space-y-1"
        >
          {PERMISSION_PROFILES.map((profile) => {
            const active = profile === value;
            const ItemIcon = profileIcon(profile);
            const isFull = profile === 'full_auto';
            return (
              <button
                key={profile}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => {
                  onChange(profile);
                  setOpen(false);
                }}
                className={`w-full text-left px-2.5 py-2 rounded-xl flex items-start justify-between gap-2 transition ${
                  active
                    ? isFull
                      ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200'
                      : 'bg-indigo-50/80 dark:bg-indigo-950/40 text-zinc-900 dark:text-zinc-100'
                    : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800/80'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  <ItemIcon
                    className={`w-4 h-4 mt-0.5 shrink-0 ${
                      isFull
                        ? 'text-amber-600 dark:text-amber-400'
                        : active
                          ? 'text-indigo-600 dark:text-indigo-400'
                          : 'text-zinc-400'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-medium">{permissionLabels[profile]}</div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed mt-0.5">
                      {permissionDescriptions[profile]}
                    </div>
                  </div>
                </div>
                {active && (
                  <Check
                    className={`w-4 h-4 mt-0.5 shrink-0 ${
                      isFull ? 'text-amber-600 dark:text-amber-400' : 'text-indigo-600 dark:text-indigo-400'
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
