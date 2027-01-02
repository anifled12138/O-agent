import { AccessControl, ExtensionActivity } from './ExtensionAccess';
import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  FolderOpen,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldCheck,
  ShieldOff,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../../api';
import { extensionRuntime } from '../../extensions/runtime';
import { useExtensionRegistry } from '../../extensions/useExtensionRegistry';

const SOURCE_LABELS: Record<string, string> = {
  builtin: '内置基线',
  installed: '正式版',
  dev: '开发热重载',
};

const PHASE_BADGE: Record<string, { label: string; cls: string }> = {
  active: { label: '运行中', cls: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  activating: { label: '加载中', cls: 'bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300' },
  degraded: { label: '更新异常（保留旧版）', cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300' },
  disabled: { label: '已停用', cls: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400' },
  quarantined: { label: '已隔离', cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300' },
};

export function ClientExtensionsPane({
  onToast,
}: {
  onToast: (msg: string, err?: boolean) => void;
}) {
  const snapshot = useExtensionRegistry();
  const [catalog, setCatalog] = useState<import('@harness/api-contracts').ExtensionCapability[]>();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [showCreate, setShowCreate] = useState(false);

  const isDesktop = Boolean(window.oDesktop?.isDesktop);

  async function runAction(id: string, fn: () => Promise<void>) {
    setBusyId(id);
    try {
      await fn();
      await extensionRuntime.refresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleScaffold() {
    const cleanId = newId.trim();
    const cleanName = newName.trim();
    if (!cleanId || !cleanName) return;
    setCreating(true);
    try {
      const res = await apiFetch<{ ok: boolean; devDir: string }>('/api/v2/client-extensions/scaffold', {
        method: 'POST',
        body: JSON.stringify({ id: cleanId, name: cleanName }),
      });
      setNewId('');
      setNewName('');
      setShowCreate(false);
      await extensionRuntime.refresh();
      onToast(`已创建并热加载扩展 ${cleanName}（源码位于 ${res.devDir}）`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '创建扩展失败', true);
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="space-y-5">
      {snapshot.safeMode && (
        <div className="rounded-2xl border border-amber-300/80 dark:border-amber-700/70 bg-amber-50/90 dark:bg-amber-950/30 p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              当前处于安全模式
            </div>
            <p className="text-xs text-amber-700 dark:text-amber-300">
              {snapshot.safeModeReason || '所有用户前端扩展与自定义样式已暂停，可在下方停用或退出开发态后恢复。'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.delete('safe-mode');
              url.searchParams.delete('safeMode');
              window.location.href = url.toString();
            }}
            className="px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
          >
            退出安全模式并重载
          </button>
        </div>
      )}

      <section className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white/95 dark:bg-[#16161a]/95 p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              开放前端扩展（Open UI Runtime）
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              原生主渲染器 ESM 扩展，支持 .dev/ 源码即写即改毫秒热重载，出错自动保活上一版本且应用升级永不丢失
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void extensionRuntime.refresh().then(() => onToast('已刷新扩展状态'))}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              刷新
            </button>
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition"
            >
              <Plus className="w-3.5 h-3.5" />
              新建实时扩展
            </button>
          </div>
        </div>

        <details className="text-xs" onToggle={event => {
          if (!event.currentTarget.open) return;
          setCatalog(undefined);
          void apiFetch<{ capabilities: import('@harness/api-contracts').ExtensionCapability[] }>(
            '/api/v2/client-extensions/capabilities'
          ).then(result => setCatalog(result.capabilities)).catch(error => {
            setCatalog([]);
            onToast(String(error), true);
          });
        }}>
          <summary className="cursor-pointer font-medium">可申请的能力与调用示例</summary>
          <p className="mt-2">可让 AI 创建纯计算工具，启用后会自动列在这里。扩展声明用途后，在下方逐项授权。仅信任来源可靠的主窗口扩展。</p>
          {!catalog && <p>正在读取能力目录…</p>}
          {catalog?.map(item => <details key={item.id} className="mt-2 break-all">
            <summary className="cursor-pointer">{item.id} — {item.description}</summary>
            <pre className="mt-2 whitespace-pre-wrap">{[
              'plugin.json → client.capabilityRequests',
              JSON.stringify({ [item.id]: '填写具体用途' }, null, 2),
              '输入结构', JSON.stringify(item.inputSchema, null, 2),
              'await ctx.host.invoke(' + JSON.stringify(item.id) + ', input)',
            ].join('\n')}</pre>
          </details>)}
        </details>
        {showCreate && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900/70 p-3.5 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input
                type="text"
                value={newId}
                onChange={(e) => setNewId(e.target.value)}
                placeholder="扩展 ID（如 custom.clock）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-1.5 text-xs font-mono text-zinc-800 dark:text-zinc-200 focus:outline-none focus:border-zinc-400"
              />
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="显示名称（如 悬浮时钟）"
                className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-1.5 text-xs text-zinc-800 dark:text-zinc-200 focus:outline-none focus:border-zinc-400"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="px-2.5 py-1 rounded-lg text-xs text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
              >
                取消
              </button>
              <button
                type="button"
                disabled={creating || !newId.trim() || !newName.trim()}
                onClick={() => void handleScaffold()}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {creating ? '生成中...' : '生成并热加载'}
              </button>
            </div>
          </div>
        )}

        {snapshot.statuses.length === 0 ? (
          <div className="py-8 text-center text-xs text-zinc-400 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800">
            暂无开放前端扩展
          </div>
        ) : (
          <div className="space-y-3">
            {snapshot.statuses.map((st) => {
              const ext = st.view;
              const badge = PHASE_BADGE[st.phase] ?? PHASE_BADGE.disabled;
              const isBusy = busyId === ext.id;
              return (
                <div
                  key={ext.id}
                  className="rounded-xl border border-zinc-200/90 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/40 p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                          {ext.name}
                        </span>
                        <span className="font-mono text-[11px] text-zinc-400">{ext.id}</span>
                        <span className="px-2 py-0.5 rounded-md text-[10px] font-medium bg-zinc-200/70 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                          {SOURCE_LABELS[ext.activeSource] ?? ext.activeSource} v{ext.version}
                        </span>
                        <span className={`px-2 py-0.5 rounded-md text-[10px] font-medium ${badge.cls}`}>
                          {badge.label}
                        </span>
                        {!ext.trusted && (
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-medium bg-amber-500/15 text-amber-700 dark:text-amber-300">
                            未授权主渲染器执行
                          </span>
                        )}
                      </div>
                      {ext.enabled && ext.trusted && ext.access?.map(item =>
                        <AccessControl key={item.id + ext.moduleRevision} ext={ext} item={item} busy={isBusy} run={runAction} toast={onToast}/>)}
                      {!!ext.access?.length && <ExtensionActivity id={ext.id}/>}
                      {ext.description && (
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">{ext.description}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-zinc-400">
                        <span>rev {st.appliedRevision?.slice(0, 8) || ext.revision.slice(0, 8)}</span>
                        <span>js {ext.moduleRevision.slice(0, 8)}</span>
                        <span>css {ext.styleRevision.slice(0, 8)}</span>
                        {ext.devDir && <span className="truncate max-w-md">{ext.devDir}</span>}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(ext.id, async () => {
                            await apiFetch(`/api/v2/client-extensions/${encodeURIComponent(ext.id)}/dev`, {
                              method: 'PUT',
                              body: JSON.stringify({ enabled: !ext.enabled }),
                            });
                            onToast(ext.enabled ? `已停用 ${ext.name}` : `已启用 ${ext.name}`);
                          })
                        }
                        className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition"
                      >
                        {ext.enabled ? '停用' : '启用'}
                      </button>

                      {!ext.trusted ? (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(ext.id, async () => {
                              await apiFetch(`/api/v2/client-extensions/${encodeURIComponent(ext.id)}/dev`, {
                                method: 'PUT',
                                body: JSON.stringify({ trusted: true, enabled: true }),
                              });
                              onToast(`已授予 ${ext.name} 主渲染器执行信任`);
                            })
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40 transition"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          授权信任
                        </button>
                      ) : (
                        ext.activeSource !== 'builtin' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(ext.id, async () => {
                                await apiFetch(`/api/v2/client-extensions/${encodeURIComponent(ext.id)}/dev`, {
                                  method: 'PUT',
                                  body: JSON.stringify({ trusted: false }),
                                });
                                onToast(`已撤销 ${ext.name} 信任`);
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-500 hover:text-rose-600 transition"
                          >
                            <ShieldOff className="w-3.5 h-3.5" />
                            撤销信任
                          </button>
                        )
                      )}

                      {!ext.devEnabled && (ext.hasBuiltin || ext.hasInstalled) && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(ext.id, async () => {
                              const res = await apiFetch<{ ok: boolean; devDir: string }>(
                                `/api/v2/client-extensions/${encodeURIComponent(ext.id)}/fork-dev`,
                                { method: 'POST' },
                              );
                              onToast(`已切入开发态，可直接编辑源码：${res.devDir}`);
                            })
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
                        >
                          <Code2 className="w-3.5 h-3.5" />
                          自定义此扩展
                        </button>
                      )}

                      {ext.devEnabled && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void runAction(ext.id, async () => {
                                const res = await apiFetch<{ ok: boolean; version: string }>(
                                  `/api/v2/client-extensions/${encodeURIComponent(ext.id)}/publish-dev`,
                                  { method: 'POST', body: JSON.stringify({}) },
                                );
                                onToast(`已发布为正式版 v${res.version}，并切回正式归档运行`);
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition"
                          >
                            <Rocket className="w-3.5 h-3.5" />
                            发布正式版
                          </button>
                          {(ext.hasBuiltin || ext.hasInstalled) && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                void runAction(ext.id, async () => {
                                  await apiFetch(`/api/v2/client-extensions/${encodeURIComponent(ext.id)}/dev`, {
                                    method: 'PUT',
                                    body: JSON.stringify({ devEnabled: false }),
                                  });
                                  onToast('已退出开发态，恢复正式/内置版本（源码已保留）');
                                })
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              退出开发态
                            </button>
                          )}
                        </>
                      )}

                      {isDesktop && ext.devDir && (
                        <button
                          type="button"
                          onClick={() => void window.oDesktop?.openPath(ext.devDir!)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
                        >
                          <FolderOpen className="w-3.5 h-3.5" />
                          源码目录
                        </button>
                      )}
                    </div>
                  </div>

                  {st.lastError && (
                    <div className="rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 p-3 text-xs space-y-1">
                      <div className="font-medium text-rose-700 dark:text-rose-300 flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          更新失败（{st.appliedRevision ? `已保活上一版本 ${st.appliedRevision.slice(0, 8)}` : '尚未激活'}）：
                          {st.lastError.message}
                        </span>
                      </div>
                      {st.lastError.stack && (
                        <pre className="text-[11px] font-mono text-rose-600/90 dark:text-rose-300/80 overflow-x-auto max-h-32 whitespace-pre-wrap">
                          {st.lastError.stack}
                        </pre>
                      )}
                    </div>
                  )}

                  {st.phase === 'active' && st.appliedRevision && (
                    <div className="flex items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      <span>当前浏览器已激活 {st.appliedRevision.slice(0, 8)}</span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
