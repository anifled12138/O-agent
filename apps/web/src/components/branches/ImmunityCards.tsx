import { LoadStatus } from '../LoadStatus';
import { ShieldAlert, Trash2, Power } from 'lucide-react';
import { apiFetch, type ImmunityCardView } from '../../api';
import type { BranchSources } from './types';

export function ImmunityCards({
  immunityCards, sources, onToast, loadAll,
}: {
  immunityCards: ImmunityCardView[];
  sources: BranchSources;
  onToast: (msg: string, err?: boolean) => void;
  loadAll: () => Promise<void>;
}) {
  async function handleToggleImmunity(card: ImmunityCardView) {
    const nextStatus = card.status === 'active' ? 'deprecated' : 'active';
    try {
      await apiFetch(`/api/v2/immunity/${card.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      onToast(nextStatus === 'active' ? '已激活该踩坑免疫卡片' : '已停用该踩坑免疫卡片');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDeleteImmunity(cardId: string) {
    try {
      await apiFetch(`/api/v2/immunity/${cardId}`, { method: 'DELETE' });
      onToast('已删除免疫卡片');
      await loadAll();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-medium text-zinc-800 dark:text-zinc-100">
          <ShieldAlert className="w-3.5 h-3.5 text-amber-500" />
          踩坑免疫库
        </span>
        <span className="text-[10px] text-zinc-400">0 常驻 Token / 命中触发</span>
      </div>

      {sources.immunity?.source !== 'live' ? (
        <LoadStatus label="免疫库" state={sources.immunity} retry={loadAll} />
      ) : immunityCards.length === 0 ? (
        <div className="text-[11px] text-zinc-400 leading-relaxed py-1">
          当工具执行失败并成功自愈后，系统会自动蒸馏执行指纹卡片（重复确认 ≥ 2 次激活，误报自动衰减）。平时零 Token 占用。
        </div>
      ) : (
        <div className="space-y-2">
          {immunityCards.map((card) => (
            <div
              key={card.id}
              className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 p-2.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] font-medium text-zinc-800 dark:text-zinc-200 truncate">
                  {card.toolName}
                  {card.commandPrefix ? ` / ${card.commandPrefix}` : ''}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-full ${
                      card.status === 'active'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : card.status === 'candidate'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-500'
                    }`}
                  >
                    {card.status === 'active' ? '已激活' : card.status === 'candidate' ? '候选中' : '已淘汰'}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleToggleImmunity(card)}
                    className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                    aria-label={card.status === 'active' ? '停用卡片' : '立即激活卡片'} data-oa-tip=""
                  >
                    <Power className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteImmunity(card.id)}
                    className="p-1 rounded hover:bg-rose-100 dark:hover:bg-rose-950/40 text-zinc-400 hover:text-rose-600"
                    aria-label="删除卡片" data-oa-tip=""
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <div className="text-[10px] text-rose-600/90 dark:text-rose-400/90 truncate" title={card.errorPattern}>
                特征：{card.errorPattern}
              </div>
              <div className="text-[11px] text-zinc-600 dark:text-zinc-300 leading-snug">
                建议：{card.recommendedFix}
              </div>
              <div className="flex items-center gap-2.5 text-[10px] text-zinc-400 font-mono">
                <span>确认 {card.confirmations}</span>
                <span>命中 {card.hits}</span>
                <span>反例 {card.falsePositives}</span>
                <span>置信 {Math.round(card.confidence * 100)}%</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
