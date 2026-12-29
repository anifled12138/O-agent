import { useState } from 'react';
import {
  SlidersHorizontal,
  Star,
  Trash2,
  Zap,
  Loader2,
  Eye,
  Brain,
  Check,
} from 'lucide-react';
import { effortChoices, effortNames, type ModelOption } from '../../api';

const CONTEXT_PRESETS = [
  { label: '4K', value: 4096 },
  { label: '8K', value: 8192 },
  { label: '16K', value: 16384 },
  { label: '32K', value: 32768 },
  { label: '64K', value: 65536 },
  { label: '128K', value: 128000 },
  { label: '200K', value: 200000 },
  { label: '1M', value: 1000000 },
];

function formatContext(tokens: number): string {
  if (tokens >= 1000000) return `${Math.round(tokens / 100000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export function ModelRowEditor({
  model,
  local,
  isDefault,
  suggestions,
  testState,
  onToggleEnabled,
  onSetDefault,
  onUpdate,
  onDelete,
  onTest, onProbe,
}: {
  model: ModelOption;
  local: boolean;
  isDefault: boolean;
  suggestions?: string[];
  testState?: { status: 'testing' | 'ok' | 'error'; detail?: string };
  onToggleEnabled: () => void;
  onSetDefault: () => void;
  onUpdate: (oldId: string, updated: ModelOption) => void;
  onDelete: () => void;
  onTest: () => void;
  onProbe: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [draftId, setDraftId] = useState(model.id);
  const [draftAlias, setDraftAlias] = useState(model.displayName ?? '');
  const [draftCtx, setDraftCtx] = useState(String(model.contextWindow || 128000));
  const [draftVision, setDraftVision] = useState(Boolean(model.supportsVision));
  const [draftReasoning, setDraftReasoning] = useState(Boolean(model.supportsReasoning));

  const [policy, setPolicy] = useState(model);
  const limits = draftId.trim() === model.id ? model.limits : undefined;
  const ceiling = Math.min(limits?.native ?? Infinity, limits?.deployed ?? Infinity);
  const outputCeiling = Math.min(limits?.output ?? Infinity, Number(draftCtx) - 1);
  const output = policy.maxTokens ?? Math.min(8192, Math.floor(Number(draftCtx) / 4));
  const ratio = policy.compressAt ?? 75;
  const presets = [
    { label:'经济', context:local ? 4096 : 32768, output:local ? 1024 : 4096, ratio:65 },
    { label:'均衡', context:local ? 8192 : 65536, output:local ? 2048 : 8192, ratio:75 },
    { label:'性能', context:local ? 16384 : 128000, output:local ? 4096 : 16384, ratio:85 },
  ].map(p => {
    const context = Math.min(ceiling,p.context);
    return { ...p, context, output:Math.min(p.output,limits?.output ?? Infinity,Math.floor(context/4)) };
  });
  const invalid = !Number.isSafeInteger(Number(draftCtx)) || Number(draftCtx) > ceiling ||
    !Number.isSafeInteger(output) || output < 1 || output > outputCeiling ||
    !Number.isInteger(ratio) || ratio < 50 || ratio > 90 ||
    (policy.taskTokens != null && (!Number.isSafeInteger(policy.taskTokens) || policy.taskTokens < 1)) ||
    (policy.rates && (Object.values(policy.rates).some(n => n < 0 || !Number.isFinite(n)) ||
      !(policy.rates.input || policy.rates.output || policy.rates.cached)));
  const field = 'w-full rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-xs';
  function openEditor() {
    setPolicy(model);
    setDraftId(model.id);
    setDraftAlias(model.displayName ?? '');
    setDraftCtx(String(model.contextWindow || 128000));
    setDraftVision(Boolean(model.supportsVision));
    setDraftReasoning(Boolean(model.supportsReasoning));
    setExpanded(true);
  }

  function applyEdit() {
    const cleanId = draftId.trim();
    if (!cleanId || invalid) return;
    const parsedCtx = Number(draftCtx);
    onUpdate(model.id, {
      ...policy, limits, maxTokens: output,
      effort: draftReasoning && effortChoices(limits?.efforts)?.includes(policy.effort ?? '') ? policy.effort : undefined,
      id: cleanId,
      displayName: draftAlias.trim() || undefined,
      contextWindow: parsedCtx,
      supportsVision: draftVision,
      supportsReasoning: draftReasoning,
    });
    setExpanded(false);
  }

  return (
    <div
      className={`rounded-xl border transition ${
        expanded
          ? 'border-indigo-400 dark:border-indigo-500/60 bg-white dark:bg-zinc-900 shadow-xs'
          : model.enabled
            ? 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900'
            : 'border-transparent bg-zinc-50/70 dark:bg-zinc-950/60 hover:border-zinc-200 dark:hover:border-zinc-800'
      }`}
    >
      {/* Compact Row */}
      <div className="px-3 py-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          {/* Toggle Switch */}
          <button
            type="button"
            role="switch"
            aria-checked={model.enabled}
            onClick={onToggleEnabled}
            className={`w-8 h-4.5 rounded-full transition-colors relative shrink-0 ${
              model.enabled ? 'bg-zinc-900 dark:bg-zinc-100' : 'bg-zinc-300 dark:bg-zinc-700'
            }`}
            title={model.enabled ? '已在对话框显示，点击隐藏' : '点击启用并在对话框显示'}
          >
            <span
              className={`block w-3.5 h-3.5 rounded-full bg-white dark:bg-zinc-900 transition-transform ${
                model.enabled ? 'translate-x-4' : 'translate-x-0.5'
              }`}
            />
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span
                className={`text-xs font-medium truncate ${
                  model.enabled ? 'text-zinc-900 dark:text-zinc-100' : 'text-zinc-500 dark:text-zinc-400'
                }`}
              >
                {model.displayName || model.id}
              </span>
              {model.displayName && (
                <span className="font-mono text-[10px] text-zinc-400 truncate">({model.id})</span>
              )}
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400">
                {formatContext(model.contextWindow)}
              </span>
              {model.supportsVision && (
                <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-sky-50 dark:bg-sky-500/15 text-sky-600 dark:text-sky-300">
                  <Eye className="w-2.5 h-2.5" /> 视觉
                </span>
              )}
              {model.supportsReasoning && (
                <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-violet-50 dark:bg-violet-500/15 text-violet-600 dark:text-violet-300">
                  <Brain className="w-2.5 h-2.5" /> 思考
                </span>
              )}
              {isDefault && model.enabled && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium">
                  默认
                </span>
              )}
              {model.missingUpstream && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-500/15 text-rose-600 dark:text-rose-300"
                  title="上次从接口拉取模型列表时未包含此模型，可能已下线或改名"
                >
                  接口已下线
                </span>
              )}
            </div>
            {testState && testState.status !== 'testing' && (
              <div
                className={`text-[11px] mt-0.5 truncate ${
                  testState.status === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                }`}
              >
                {testState.detail}
              </div>
            )}
          </div>
        </div>

        {/* Inline Action Buttons */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onTest}
            disabled={testState?.status === 'testing'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            title="测试此模型连通性"
          >
            {testState?.status === 'testing' ? (
              <Loader2 className="w-3 h-3 animate-spin text-indigo-500" />
            ) : (
              <Zap className="w-3 h-3" />
            )}
            <span className="hidden sm:inline">测试</span>
          </button>

          {model.enabled && !isDefault && (
            <button
              type="button"
              onClick={onSetDefault}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-amber-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              title="设为该供应商默认模型"
            >
              <Star className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => (expanded ? setExpanded(false) : openEditor())}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] transition ${
              expanded
                ? 'bg-indigo-50 dark:bg-indigo-500/20 text-indigo-600 dark:text-indigo-300 font-medium'
                : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
            title="修改模型 ID、别名、上下文窗口与能力"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>配置</span>
          </button>

          <button
            type="button"
            onClick={onDelete}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
            title="移除该模型"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* In-Place Expanded Per-Model Editor */}
      {expanded && (
        <div className="px-3.5 pb-3.5 pt-2.5 border-t border-zinc-100 dark:border-zinc-800 space-y-3 bg-zinc-50/60 dark:bg-zinc-950/40 rounded-b-xl">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-zinc-500 mb-1">模型 ID（可下拉选择或手动输入）</label>
              <input
                list={`model-suggestions-${model.id}`}
                value={draftId}
                onChange={(e) => setDraftId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') applyEdit();
                }}
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-xs font-mono"
              />
              {suggestions && suggestions.length > 0 && (
                <datalist id={`model-suggestions-${model.id}`}>
                  {suggestions.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              )}
            </div>
            <div>
              <label className="block text-[11px] text-zinc-500 mb-1">自定义显示名（可选）</label>
              <input
                value={draftAlias}
                onChange={(e) => setDraftAlias(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') applyEdit();
                }}
                placeholder={draftId}
                className="w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="w-full flex items-center gap-1.5 text-xs text-zinc-500">
                {local ? '本地预算' : '预算预设'}
                {presets.map(p => <button key={p.label} type="button"
                  aria-pressed={Number(draftCtx) === p.context && output === p.output && ratio === p.ratio}
                  className="px-2 py-1 rounded-md bg-zinc-100 dark:bg-zinc-800 aria-pressed:bg-indigo-600 aria-pressed:text-white"
                  title={'窗口 ' + p.context + ' · 输出 ' + p.output + ' · 压缩 ' + p.ratio + '%'}
                  onClick={()=>{ setDraftCtx(String(p.context)); setPolicy({...policy,maxTokens:p.output,compressAt:p.ratio}); }}>
                  {p.label}
                </button>)}
              </div>
              <span className="text-[11px] text-zinc-500 mr-1">上下文预算</span>
              {CONTEXT_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  disabled={p.value > ceiling}
                  style={{ opacity: p.value > ceiling ? 0.35 : 1 }}
                  onClick={() => {
                    setDraftCtx(String(p.value));
                    setPolicy({ ...policy, maxTokens: Math.min(output, p.value / 4) });
                  }}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-mono border transition ${
                    Number(draftCtx) === p.value
                      ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                      : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {p.label}
                </button>
              ))}
              <input
                type="number"
                min={2} max={Number.isFinite(ceiling) ? ceiling : undefined}
                step={1}
                value={draftCtx}
                onChange={(e) => setDraftCtx(e.target.value)}
                className="w-24 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-0.5 text-[11px] font-mono"
              />
            </div>
          </div>

          <div className="space-y-2 text-xs text-zinc-500 dark:text-zinc-400">
            <p>模型上限 {limits?.native ?? '未知'} · 服务上限 {limits?.deployed ?? '未知'} · 输出上限 {limits?.output ?? '未知'} · 工具调用 {limits?.tools == null ? '未确认' : limits.tools ? '支持' : '不支持'}</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <label>单次输出上限<input className={field} type="number" min={1} max={outputCeiling} value={output} onChange={e => setPolicy({...policy,maxTokens:Number(e.target.value)})}/></label>
              <label>压缩阈值 (%)<input className={field} type="number" min={50} max={90} value={ratio} onChange={e => setPolicy({...policy,compressAt:Number(e.target.value)})}/></label>
              <label>任务 Token 预算<input className={field} type="number" min={1} value={policy.taskTokens ?? ''} placeholder="不限" onChange={e => setPolicy({...policy,taskTokens:e.target.value ? Number(e.target.value) : undefined})}/></label>
              <label>思考强度<select className={field} disabled={!draftReasoning || !limits?.efforts?.length} value={draftReasoning ? policy.effort ?? '' : ''} onChange={e => setPolicy({...policy, effort:e.target.value})}>
                <option value="">厂商默认</option>
                {effortChoices(limits?.efforts)?.map(e => <option key={e} value={e}>{effortNames[e] ?? e}</option>)}
              </select></label>
            </div>
            {draftReasoning && policy.effort === 'auto' && <p>自动模式按任务复杂度、重试情况和剩余预算逐步选档，仍受输出和费用上限约束。</p>}
            {!invalid && <p>实际压缩可能因预留输出空间、工具和小窗口提前触发。预设不会调整费率或任务预算。</p>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={!!policy.rates} onChange={e=>setPolicy({...policy,rates:e.target.checked ? {input:0,cached:0,output:0,budget:0} : undefined})}/>按每百万 Token 单价估算费用（统一币种）</label>
            {policy.rates && <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">{(['input','cached','output','budget'] as const).map(key =>
                <label key={key}>{{input:'输入',cached:'缓存命中',output:'输出',budget:'任务预算 (0 不限)'}[key]}
                  <input type="number" min={0} step="any" className={field} value={policy.rates![key]} onChange={e=>setPolicy({...policy,rates:{...policy.rates!,[key]:Number(e.target.value)}})}/>
                </label>)}</div>
              <p>按本次运行估算，未计入阶梯价格和额外服务收费。达到预算后停止后续请求。</p>
            </>}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="rounded-md border px-2 py-1 text-indigo-600 dark:text-indigo-300 disabled:opacity-40"
                disabled={testState?.status === 'testing' || draftId !== model.id} onClick={onProbe}>
                检测工具与推理
              </button>
              <span>发送测试请求，最多输出 256 Token，可能收费。不会执行工具或改写模型配置。</span>
            </div>
            {invalid && <p role="alert" className="text-amber-600">请检查上下文和输出上限、50–90% 压缩阈值、预算及非零费率。</p>}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-4 text-xs text-zinc-600 dark:text-zinc-300">
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={limits?.vision === false}
                  checked={draftVision}
                  onChange={(e) => setDraftVision(e.target.checked)}
                  className="rounded accent-indigo-600"
                />
                支持图片输入 (Vision)
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={limits?.reasoning === false}
                  checked={draftReasoning}
                  onChange={(e) => setDraftReasoning(e.target.checked)}
                  className="rounded accent-indigo-600"
                />
                支持思考过程 (Reasoning)
              </label>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setExpanded(false)}
                className="px-2.5 py-1 rounded-lg text-xs text-zinc-500 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
              >
                取消
              </button>
              <button
                type="button"
                onClick={applyEdit}
                disabled={!draftId.trim() || invalid}
                className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-40"
              >
                <Check className="w-3.5 h-3.5" />
                应用修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
