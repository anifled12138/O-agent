import { useState } from 'react';
import { Loader2, Play, RefreshCw } from 'lucide-react';
import type { DeclarativeWidgetAction, MountedUiPanelView } from '@harness/api-contracts';
import { uiPluginsApi } from '../../services/platformApi';

const TONE_CLASS: Record<string, string> = {
  success: 'text-emerald-600 dark:text-emerald-400',
  warning: 'text-amber-600 dark:text-amber-400',
  danger: 'text-rose-600 dark:text-rose-400',
  neutral: 'text-zinc-900 dark:text-zinc-100',
};

export function DeclarativeWidgetRenderer({
  panel,
  sessionId,
  toolPayload,
  onToast,
}: {
  panel: MountedUiPanelView;
  sessionId?: string | null;
  toolPayload?: unknown;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const schema = panel.declarativeSchema;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [lastOutput, setLastOutput] = useState<unknown>(toolPayload ?? null);
  const [lastSummary, setLastSummary] = useState<string | null>(null);

  if (!schema) {
    return (
      <div className="p-4 text-xs text-zinc-400">
        插件面板「{panel.title}」未提供有效的 declarativeSchema。
      </div>
    );
  }

  const canInvoke = panel.permissions.includes('invoke_own_tools');

  async function runTool(actionId: string, toolName: string, args: Record<string, unknown> = {}) {
    if (!canInvoke) {
      onToast('该面板未声明 invoke_own_tools 权限，已拒绝调用', true);
      return;
    }
    setBusyAction(actionId);
    try {
      const res = await uiPluginsApi.invokeTool(panel.pluginId, toolName, args, sessionId, panel.panelId);
      setLastOutput(res.output);
      setLastSummary(res.summary ?? `已执行 ${toolName}`);
      onToast(res.summary ?? `已执行插件工具 ${toolName}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAction(action: DeclarativeWidgetAction) {
    if (action.confirmMessage && !window.confirm(action.confirmMessage)) return;
    await runTool(action.id, action.toolName, action.defaultArgs ?? {});
  }

  return (
    <div className="p-4 space-y-4 text-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">{schema.title}</h3>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-medium shrink-0">
              原生声明式
            </span>
          </div>
          {schema.description && (
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">{schema.description}</p>
          )}
        </div>

        {schema.refreshTool && canInvoke && (
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void runTool('__refresh__', schema.refreshTool!)}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 shrink-0"
            title="刷新面板数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyAction === '__refresh__' ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {schema.blocks.map((block, idx) => {
        if (block.kind === 'stats') {
          return (
            <div key={idx} className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              {block.items.map((item) => (
                <div
                  key={item.label}
                  className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 space-y-1"
                >
                  <div className="text-[11px] text-zinc-400">{item.label}</div>
                  <div
                    className={`text-base font-semibold tabular-nums ${
                      TONE_CLASS[item.tone ?? 'neutral'] ?? TONE_CLASS.neutral
                    }`}
                  >
                    {item.value}
                  </div>
                </div>
              ))}
            </div>
          );
        }

        if (block.kind === 'markdown') {
          return (
            <div
              key={idx}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-3 text-xs text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap leading-relaxed"
            >
              {block.content}
            </div>
          );
        }

        if (block.kind === 'kv_list') {
          return (
            <div
              key={idx}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] divide-y divide-zinc-100 dark:divide-zinc-800/80"
            >
              {block.items.map((row) => (
                <div key={row.key} className="px-3 py-2 flex items-center justify-between gap-3">
                  <span className="text-zinc-500">{row.key}</span>
                  <span className="font-mono text-zinc-900 dark:text-zinc-100 truncate">{row.value}</span>
                </div>
              ))}
            </div>
          );
        }

        if (block.kind === 'table') {
          return (
            <div
              key={idx}
              className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-[#16161a] overflow-x-auto"
            >
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-zinc-100 dark:border-zinc-800 text-[11px] text-zinc-400">
                    {block.columns.map((col) => (
                      <th key={col} className="px-3 py-2 font-medium">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
                  {block.rows.map((cells, rIdx) => (
                    <tr key={rIdx} className="text-zinc-700 dark:text-zinc-200">
                      {cells.map((cell, cIdx) => (
                        <td key={cIdx} className="px-3 py-2 font-mono text-[11px]">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        if (block.kind === 'actions') {
          return (
            <div key={idx} className="flex flex-wrap items-center gap-2">
              {block.actions.map((action) => {
                const isRunning = busyAction === action.id;
                const cls =
                  action.variant === 'danger'
                    ? 'bg-rose-600 hover:bg-rose-500 text-white'
                    : action.variant === 'primary'
                      ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90'
                      : 'border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800';
                return (
                  <button
                    key={action.id}
                    type="button"
                    disabled={!canInvoke || busyAction !== null}
                    onClick={() => void handleAction(action)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition disabled:opacity-40 ${cls}`}
                  >
                    {isRunning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3 h-3" />}
                    <span>{action.label}</span>
                  </button>
                );
              })}
            </div>
          );
        }

        return null;
      })}

      {lastSummary && (
        <div className="rounded-xl border border-indigo-200/70 dark:border-indigo-800/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-3 space-y-1.5">
          <div className="font-medium text-indigo-800 dark:text-indigo-200">{lastSummary}</div>
          {lastOutput !== null && lastOutput !== undefined && (
            <pre className="text-[11px] font-mono text-zinc-600 dark:text-zinc-300 overflow-x-auto max-h-36 whitespace-pre-wrap">
              {typeof lastOutput === 'string' ? lastOutput : JSON.stringify(lastOutput, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
