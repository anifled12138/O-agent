import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Database,
  Download,
  FileJson,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { BackupExportSummary, VaultRotateResult } from '@harness/api-contracts';
import { opsApi, type CasStorageStats, type ProfileImportResult } from '../../services/platformApi';

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatBytes(bytes: number): string {
  const kb = 1024; // Binary storage units, consistent with backup sizes.
  if (bytes < kb) return `${bytes} B`;
  if (bytes < kb * kb) return `${(bytes / kb).toFixed(2)} KB`;
  return formatMb(bytes);
}

type PaneProps = {
  onToast: (msg: string, err?: boolean) => void;
};

function PortableProfile({ onToast }: PaneProps) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [lastProfileImport, setLastProfileImport] = useState<ProfileImportResult>();

  async function exportProfile() {
    setBusy(true);
    try {
      const { profile } = await opsApi.exportProfile();
      const blob = new Blob([JSON.stringify(profile, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      try {
        link.download = 'o-agent-profile-v2.json';
        link.click();
      } finally {
        // Let the browser start the download before releasing its URL.
        setTimeout(() => URL.revokeObjectURL(link.href));
      }
      onToast('已导出不含密钥的配置文件');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function importProfile(file: File) {
    setBusy(true);
    setLastProfileImport(undefined);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      setLastProfileImport(await opsApi.importProfile(parsed));
    } catch (err) {
      onToast(err instanceof SyntaxError ? '导入失败，文件不是有效的 JSON' :
        err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  const buttonClass = 'inline-flex items-center gap-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 px-3.5 py-2 font-medium enabled:hover:bg-zinc-100 dark:enabled:hover:bg-zinc-800 disabled:opacity-40';
  return (
    <section aria-label="可移植配置包 (Profile)" className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 space-y-3 text-zinc-900 dark:text-zinc-100">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <FileJson className="size-4 text-zinc-500" />
            可移植配置包 (Profile)
          </h2>
          <p className="text-zinc-600 dark:text-zinc-400">在设备间迁移笔记、定时任务、工具和插件配置。导出文件不含密钥。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={busy} onClick={exportProfile}>
            <Download className="size-3.5" />导出配置 JSON
          </button>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => input.current?.click()}>
            <Upload className="size-3.5" />导入配置 JSON
          </button>
          <input hidden ref={input} type="file" accept=".json,application/json" data-testid="profile-import-input"
            onChange={({ currentTarget }) => {
              const file = currentTarget.files?.[0];
              currentTarget.value = '';
              if (file) void importProfile(file);
            }}
          />
        </div>
      </div>
      <div aria-live="polite" className="empty:hidden space-y-2">
        {lastProfileImport && (
          <>
            <p className="font-medium tabular-nums">
              已导入：笔记 {lastProfileImport.importedNotes} / 定时任务 {lastProfileImport.importedAutomations} / 工具 {lastProfileImport.importedTools} / 插件 {lastProfileImport.appliedPlugins}
            </p>
            {lastProfileImport.warnings.length > 0 && (
              <details open className="rounded-xl bg-zinc-50 dark:bg-zinc-800 p-3">
                <summary className="cursor-pointer font-medium">已跳过 {lastProfileImport.skippedCount} 项</summary>
                <ul className="mt-2 space-y-1 break-words text-zinc-700 dark:text-zinc-300">
                  {lastProfileImport.warnings.map(({ kind, name, reason }, index) => (
                    <li key={index}><strong>{kind} / {name}</strong>：{reason}</li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function CasMaintenance({ onToast }: PaneProps) {
  const [state, setState] = useState<DomainState>();
  const [stats, setStats] = useState<CasStorageStats>();
  const [pruning, setPruning] = useState(false);

  const loadStats = useCallback(async () => {
    const result = await opsApi.getCasStats();
    setState(result);
    if (result.data) setStats(result.data);
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  async function prune() {
    setPruning(true);
    try {
      // Preserve recent writes for the CAS backend's one-minute grace period.
      const result = await opsApi.pruneCasTemps(60_000);
      setStats(result.stats);
      onToast(result.removedCount
        ? `已清理 ${result.removedCount} 个孤儿临时文件，释放 ${formatBytes(result.freedBytes)}`
        : '暂无超过 60 秒的过期临时文件可清理');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      await loadStats();
      setPruning(false);
    }
  }

  return (
    <section aria-label="快照缓存与临时文件 (CAS)" className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-4 text-zinc-900 dark:text-zinc-100">
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <Database className="size-4 text-zinc-500" />
        快照缓存与临时文件 (CAS)
      </h2>
      {state?.source !== 'live' && (
        <div className="[&_[role=alert]]:bg-zinc-100 [&_[role=alert]]:text-zinc-800 dark:[&_[role=alert]]:bg-zinc-900 dark:[&_[role=alert]]:text-zinc-200">
          <LoadStatus label="快照缓存统计" state={state} retry={loadStats} />
        </div>
      )}
      {stats && (
        <>
          <dl className="flex flex-wrap gap-x-10 gap-y-3 tabular-nums font-medium [&_dt]:font-normal [&_dt]:text-zinc-600 dark:[&_dt]:text-zinc-400 [&_dt]:mb-1">
            <div><dt>对象数量</dt><dd>{stats.objectCount}</dd></div>
            <div><dt>缓存体积</dt><dd>{formatBytes(stats.totalBytes)}</dd></div>
            <div><dt>孤儿临时文件</dt><dd>{stats.orphanTempCount} 个（{formatBytes(stats.orphanTempBytes)}）</dd></div>
          </dl>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-zinc-600 dark:text-zinc-400">仅清理超过 60 秒的临时文件，保留所有快照对象。</p>
            <button
              type="button"
              disabled={pruning || state?.source !== 'live' || stats.orphanTempCount === 0}
              onClick={prune}
              className="rounded-xl border border-zinc-300 dark:border-zinc-700 px-3.5 py-2 font-medium enabled:hover:bg-zinc-100 dark:enabled:hover:bg-zinc-800 disabled:opacity-40"
            >
              {pruning ? '清理中...' : '清理孤儿临时文件'}
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function BackupMigrationPane({ onToast }: PaneProps) {
  const [loadState, setLoadState] = useState<DomainState>();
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
      setLoadState(res);
      setBackups(res.data);
      return res;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBackups();
  }, [loadBackups]);

  async function handleExportBackup() {
    setExporting(true);
    try {
      const bkp = await opsApi.exportBackup();
      const result = await loadBackups();
      const saved = result.data.find(item => item.backupId === bkp.backupId);
      if (!saved?.verified) throw new Error('未能确认备份完整性，请刷新后检查');
      onToast(`一致性备份已生成并校验 (${saved.backupId}, ${saved.filesCount} 个文件)`);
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
      if (!res.ok || !res.verifiedAt) throw new Error('主密钥轮换未通过验证');
      setLastRotate(res);
      onToast(`主密钥轮换成功：重加密 ${res.rotatedCount} 条凭据，跳过 ${res.skippedCount} 条`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRotating(false);
    }
  }

  const backupSection = loadState?.source !== 'live'
    ? <LoadStatus label="备份列表" state={loadState} retry={loadBackups} />
    : (
      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Archive className="w-4 h-4 text-zinc-500" />
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                全量备份与迁移
              </h2>
            </div>
            <p className="text-zinc-500">
              在线备份数据库与插件目录并校验完整性。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button data-oa-tip="" aria-label="刷新备份列表"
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
                      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-zinc-500/12 text-zinc-700 dark:text-zinc-300 font-medium">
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
                  <ShieldCheck className="w-3.5 h-3.5 text-zinc-500" />
                  {verifyingId === b.backupId ? '验签中...' : '重新验签'}
                </button>
              </div>
            ))
          )}
        </div>
      </section>

    );

  return (
    <div className="space-y-6 text-xs">
      {backupSection}
      <PortableProfile onToast={onToast} />
      <CasMaintenance onToast={onToast} />

      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3.5">
        <div className="flex items-start gap-2.5">
          <KeyRound className="w-5 h-5 text-zinc-500 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              主密钥轮换
            </h2>
            <p className="text-zinc-500 leading-relaxed">
              更新 <code className="font-mono">HARNESS_MASTER_SECRET</code> 并保留旧密钥于 <code className="font-mono">HARNESS_FALLBACK_MASTER_SECRETS</code> 后，点击重加密全部凭据。
            </p>
          </div>
        </div>

        {lastRotate && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800/70 bg-zinc-50/60 dark:bg-zinc-950/25 p-3 text-zinc-800 dark:text-zinc-200">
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
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
          >
            <KeyRound className="w-3.5 h-3.5" />
            {rotating ? '正在原子重加密...' : '执行主密钥原子轮换'}
          </button>
        </div>
      </section>
    </div>
  );
}
