import { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Download,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { BackupExportSummary, VaultRotateResult } from '@harness/api-contracts';
import { opsApi, type DataSourceKind } from '../../services/platformApi';

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function BackupMigrationPane({
  contractMock,
  onToggleContractMock,
  onToast,
}: {
  contractMock: boolean;
  onToggleContractMock: () => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [backups, setBackups] = useState<BackupExportSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [lastRotate, setLastRotate] = useState<VaultRotateResult | null>(null);

  const loadBackups = useCallback(async () => {
    setLoading(true);
    try {
      const res = await opsApi.listBackups();
      setSource(res.source);
      setBackups(res.data);
    } finally {
      setLoading(false);
    }
  }, [contractMock]);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  async function handleExportBackup() {
    setExporting(true);
    try {
      const bkp = await opsApi.exportBackup();
      onToast(`一致性备份已生成并校验 (${bkp.backupId}, ${bkp.filesCount} 个文件)`);
      await loadBackups();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(false);
    }
  }

  async function handleVerifyBackup(backupId: string) {
    setVerifyingId(backupId);
    try {
      const res = await opsApi.verifyBackup(backupId);
      if (res.ok) onToast(`备份 ${backupId} 完整性校验通过（${res.verifiedFiles} 项文件 + SQLite integrity_check）`);
      else onToast(res.error ?? '备份校验未通过', true);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setVerifyingId(null);
    }
  }

  async function handleRotateVault() {
    if (
      !window.confirm(
        '确认执行主密钥原子轮换？系统将在单个 SQLite 事务中将全部旧密钥加密的凭据重加密为当前 HARNESS_MASTER_SECRET 并逐条回读验证。',
      )
    ) {
      return;
    }
    setRotating(true);
    try {
      const res = await opsApi.rotateVault();
      setLastRotate(res);
      onToast(`主密钥轮换成功：重加密 ${res.rotatedCount} 条凭据，跳过 ${res.skippedCount} 条`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRotating(false);
    }
  }

  if (source === 'unavailable') {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-3">
        <Archive className="w-8 h-8 text-zinc-300 dark:text-zinc-700 mx-auto" />
        <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
          一键全量备份与主密钥轮换服务尚未挂载
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          等待 Track 10B 后端合入后即可在界面一键执行 SQLite WAL 在线一致性备份、SHA-256 验签及主密钥原子轮换。
        </p>
        <button
          type="button"
          onClick={onToggleContractMock}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
        >
          <Sparkles className="w-3.5 h-3.5" />
          开启契约预览
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 text-xs">
      {/* Section 1: Online Consistent Backup & Migration */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Archive className="w-4 h-4 text-indigo-500" />
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                全量一致性备份与跨端迁移（Desktop / Linux Cloud）
              </h2>
              {source === 'contract_preview' && (
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                  契约预览
                </span>
              )}
            </div>
            <p className="text-zinc-500">
              在线执行 SQLite WAL 一致性快照并归档 <code className="font-mono">plugins/</code> 与全文件 SHA-256 清单，支持无损迁移至新机器。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadBackups()}
              className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-500"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExportBackup()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
              {exporting ? '备份校验中...' : '立即创建全量备份'}
            </button>
          </div>
        </div>

        <div className="space-y-2">
          {backups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 p-6 text-center text-zinc-400">
              尚未生成全量备份档案
            </div>
          ) : (
            backups.map((b) => (
              <div
                key={b.backupId}
                className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/50 p-3.5 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">{b.backupId}</span>
                    {b.verified && (
                      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium">
                        <CheckCircle2 className="w-3 h-3" />
                        已校验
                      </span>
                    )}
                    <span className="text-[10px] text-zinc-400 font-mono">v{b.engineVersion}</span>
                  </div>
                  <div className="font-mono text-[10px] text-zinc-500 truncate">
                    {b.archivePath} | {formatMb(b.sizeBytes)} | {b.filesCount} 文件 | SHA256:{b.sha256.slice(0, 12)}
                  </div>
                  <div className="text-[10px] text-zinc-400">{new Date(b.createdAt).toLocaleString()}</div>
                </div>
                <button
                  type="button"
                  disabled={verifyingId === b.backupId}
                  onClick={() => void handleVerifyBackup(b.backupId)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium disabled:opacity-40"
                >
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                  {verifyingId === b.backupId ? '验签中...' : '重新验签'}
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Section 2: Atomic Master Secret Rotation */}
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3.5">
        <div className="flex items-start gap-2.5">
          <KeyRound className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              主密钥原子轮换（SecretVault Key Rotation）
            </h2>
            <p className="text-zinc-500 leading-relaxed">
              当你需要更换 <code className="font-mono">HARNESS_MASTER_SECRET</code> 时，请先将旧密钥放入环境变量{' '}
              <code className="font-mono">HARNESS_FALLBACK_MASTER_SECRETS</code> 并重启服务，随后点击下方按钮，系统会在单个 SQLite 事务中原子重加密全部模型 Key、MCP、A2A、飞书/TG/微信渠道及插件密钥，并逐条回读验证；完成后即可安全移除旧密钥。
            </p>
          </div>
        </div>

        {lastRotate && (
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/60 dark:bg-emerald-950/25 p-3 text-emerald-800 dark:text-emerald-200">
            已完成原子轮换：重加密 <strong>{lastRotate.rotatedCount}</strong> 条密文，跳过{' '}
            <strong>{lastRotate.skippedCount}</strong> 条（已使用新主密钥）| 校验时间{' '}
            {new Date(lastRotate.verifiedAt).toLocaleString()}
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={rotating}
            onClick={() => void handleRotateVault()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-medium disabled:opacity-40"
          >
            <KeyRound className="w-3.5 h-3.5" />
            {rotating ? '正在原子重加密...' : '执行主密钥原子轮换'}
          </button>
        </div>
      </section>
    </div>
  );
}
