import { useState } from 'react';
import { ShieldAlert, Check, ShieldCheck, ShieldOff, X } from 'lucide-react';
import type { PendingApproval, PermissionProfile } from '../api';
import { approvalSettingsApi } from '../services/platformApi';

export function ApprovalCard({
  approval,
  onResolve,
  allowSwitch = true,
  permissionProfile,
}: {
  approval: PendingApproval;
  allowSwitch?: boolean;
  permissionProfile?: PermissionProfile;
  onResolve: (approvalId: string, decision: 'allow' | 'allow_auto' | 'allow_tool' | 'deny') => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  async function decide(decision: 'allow' | 'allow_auto' | 'allow_tool' | 'deny') {
    if (busy) return;
    setBusy(true);
    try {
      await onResolve(approval.id, decision);
    } finally {
      setBusy(false);
    }
  }

  async function allowAndDisableVaultGuard() {
    if (busy) return;
    setBusy(true);
    try {
      await approvalSettingsApi.update({ protectVaultFiles: false });
      await onResolve(approval.id, 'allow');
    } finally {
      setBusy(false);
    }
  }

  const isVaultPromptInFullAuto =
    permissionProfile === 'full_auto' && approval.reason.includes('密钥或数据库');

  const commandOrPath =
    typeof approval.args.command === 'string'
      ? approval.args.command
      : typeof approval.args.path === 'string'
        ? approval.args.path
        : JSON.stringify(approval.args);

  return (
    <div className="rounded-2xl border border-amber-300/80 dark:border-amber-600/40 bg-white dark:bg-[#16161a] p-4 space-y-3 shadow-xs">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
            确认执行：{approval.toolName}
          </div>
          <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            {approval.reason}
          </div>
        </div>
      </div>

      <pre className="rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/80 dark:border-zinc-800 px-3 py-2 text-xs font-mono text-zinc-800 dark:text-zinc-200 overflow-x-auto whitespace-pre-wrap max-h-36">
        {commandOrPath}
      </pre>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void decide('allow')}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
        >
          <Check className="w-3.5 h-3.5" />
          允许一次
        </button>
        {!isVaultPromptInFullAuto && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide('allow_tool')}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-zinc-500" />
            本会话不再询问 {approval.toolName}
          </button>
        )}
        {allowSwitch && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide('allow_auto')}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-zinc-500" />
            切为工作区自动
          </button>
        )}
        {isVaultPromptInFullAuto && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void allowAndDisableVaultGuard()}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
          >
            <ShieldOff className="w-3.5 h-3.5 text-zinc-500" />
            允许并关闭此类拦截
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => void decide('deny')}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40 transition ml-auto"
        >
          <X className="w-3.5 h-3.5" />
          拒绝
        </button>
      </div>
    </div>
  );
}
