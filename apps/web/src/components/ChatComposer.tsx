import { effortChoices, effortNames } from '../api';
import { useEffect, useMemo, useRef, type ClipboardEvent } from 'react';
import {
  Send,
  Square,
  Paperclip,
  Shield,
  X,
  FileText,
  Image as ImageIcon,
  Minimize2,
  Loader2,
  CornerDownRight,
  ListPlus,
} from 'lucide-react';
import {
  buildOrderedEnabledModels,
  type ContextStats,
  type MessageAttachment,
  type PermissionProfile,
  type ProviderItem,
} from '../api';

function formatK(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(n);
}

export function ChatComposer({
  input,
  onInputChange,
  attachments,
  uploading,
  onAddFiles,
  onRemoveAttachment,
  providers,
  modelOrder,
  selectedProviderId,
  selectedModel, effort, onEffort,
  onSelectModel,
  permissionProfile,
  onChangePermission,
  contextStats,
  canCompact,
  compacting,
  onCompact,
  streaming,
  onSend,
  onStop,
  onSteer,
  pendingSteerCount = 0,
}: {
  input: string;
  onInputChange: (val: string) => void;
  attachments: MessageAttachment[];
  uploading: boolean;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  providers: ProviderItem[];
  modelOrder: string[];
  selectedProviderId: string;
  selectedModel: string;
  effort: string;
  onEffort: (value:string) => void;
  onSelectModel: (providerId: string, modelId: string) => void;
  permissionProfile: PermissionProfile;
  onChangePermission: (profile: PermissionProfile) => void;
  contextStats: ContextStats | null;
  canCompact: boolean;
  compacting: boolean;
  onCompact: () => void;
  streaming: boolean;
  onSend: () => void;
  onStop: () => void;
  onSteer?: (content: string, mode: 'steer' | 'follow_up') => Promise<void>;
  pendingSteerCount?: number;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const orderedModels = useMemo(
    () => buildOrderedEnabledModels(providers, modelOrder),
    [providers, modelOrder],
  );

  const current = orderedModels.find(e => e.key === selectedProviderId + '::' + selectedModel)?.model;
  const efforts = current?.supportsReasoning ? effortChoices(current.limits?.efforts) : undefined;
  useEffect(() => {
    if (effort && !efforts?.includes(effort)) onEffort('');
  }, [effort, efforts, onEffort]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 168)}px`;
  }, [input]);

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      onAddFiles(pastedFiles);
    }
  }

  const ratio = contextStats && contextStats.contextWindow > 0
    ? Math.min(1, contextStats.estimatedTokens / contextStats.contextWindow)
    : 0;

  return (
    <div className="px-4 pb-5 pt-2 shrink-0">
      <div className="max-w-3xl mx-auto rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-sm focus-within:border-zinc-400 dark:focus-within:border-zinc-600 transition p-3">
        {/* Pending Attachments Preview Strip */}
        {(attachments.length > 0 || uploading) && (
          <div className="flex flex-wrap items-center gap-2 pb-2.5 mb-2 border-b border-zinc-100 dark:border-zinc-800/80">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="relative group inline-flex items-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 py-1.5 text-xs"
              >
                {att.kind === 'image' && att.dataUrl ? (
                  <img src={att.dataUrl} alt={att.name} className="w-7 h-7 rounded-md object-cover" />
                ) : att.kind === 'image' ? (
                  <ImageIcon className="w-4 h-4 text-sky-500 shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-indigo-500 shrink-0" />
                )}
                <div className="min-w-0 max-w-[160px]">
                  <div className="truncate text-zinc-800 dark:text-zinc-200 font-medium">{att.name}</div>
                  <div className="text-[10px] text-zinc-400 font-mono">
                    {att.size < 1024 ? `${att.size}B` : `${(att.size / 1024).toFixed(1)}KB`}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(att.id)}
                  className="p-0.5 rounded-full text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200 dark:hover:bg-zinc-800"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
            {uploading && (
              <span className="inline-flex items-center gap-1.5 text-xs text-zinc-400 px-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                上传中...
              </span>
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => onInputChange(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (streaming) {
                const text = input.trim();
                if (text && onSteer) {
                  onInputChange('');
                  void onSteer(text, 'steer');
                }
              } else {
                onSend();
              }
            }
          }}
          rows={2}
          placeholder={
            streaming
              ? '任务执行中：输入补充约束并按 Enter「插话引导」实时纠偏，或点击「排队」稍后续跑...'
              : '输入任务或问题（支持粘贴截图 / 拖拽文件，Enter 发送，Shift + Enter 换行）...'
          }
          className="w-full resize-none bg-transparent text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none px-1 overflow-y-auto"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 mt-1 border-t border-zinc-100 dark:border-zinc-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Hidden File Input + Paperclip */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) onAddFiles(picked);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              title="上传文件或图片（也支持直接粘贴截图或拖入窗口）"
            >
              <Paperclip className="w-4 h-4" />
            </button>

            {/* Ordered Model Picker */}
            <select
              value={selectedProviderId && selectedModel ? `${selectedProviderId}::${selectedModel}` : ''}
              onChange={(e) => {
                const [provId, ...modelParts] = e.target.value.split('::');
                const modelId = modelParts.join('::');
                if (provId && modelId) onSelectModel(provId, modelId);
              }}
              className="text-xs bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 rounded-lg px-2.5 py-1.5 focus:outline-none max-w-[230px] truncate"
            >
              {orderedModels.length === 0 ? (
                <option value="">未配置模型</option>
              ) : (
                orderedModels.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.model.displayName || entry.model.id} · {entry.providerName}
                  </option>
                ))
              )}
            </select>

            {!!efforts?.length && (
              <select aria-label="本次思考强度" title="仅本次发送有效，发送后恢复模型设置"
                className="text-xs bg-zinc-100 dark:bg-zinc-800 rounded-lg px-2 py-1.5 max-w-36"
                disabled={streaming} value={effort} onChange={e=>onEffort(e.target.value)}>
                <option value="">思考 · {current?.effort ? effortNames[current.effort] ?? current.effort : '默认'}</option>
                {efforts.map(e => <option key={e} value={e}>本次 · {effortNames[e] ?? e}</option>)}
              </select>
            )}
            {/* Permission Profile Selector */}
            <div className="inline-flex items-center gap-1 bg-zinc-100 dark:bg-zinc-800 rounded-lg px-2 py-1 text-xs text-zinc-600 dark:text-zinc-300">
              <Shield className="w-3 h-3 text-zinc-400 shrink-0" />
              <select
                value={permissionProfile}
                onChange={(e) => onChangePermission(e.target.value as PermissionProfile)}
                className="bg-transparent focus:outline-none text-xs cursor-pointer"
                title="切换工具执行权限策略"
              >
                <option value="workspace_auto" className="bg-white dark:bg-zinc-900">工作区自动</option>
                <option value="readonly" className="bg-white dark:bg-zinc-900">只读安全</option>
                <option value="ask_every_time" className="bg-white dark:bg-zinc-900">每次确认</option>
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Context Window Meter + 1-Click Compact */}
            {contextStats && (
              <button
                type="button"
                onClick={onCompact}
                disabled={!canCompact || compacting || streaming}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg font-mono text-[11px] transition ${
                  ratio >= 0.7
                    ? 'bg-amber-50 dark:bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                } disabled:opacity-50`}
                title={canCompact ? '点击压缩早期对话上下文，释放窗口额度' : '当前上下文估算占用'}
              >
                {compacting ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Minimize2 className="w-3 h-3" />
                )}
                <span>
                  {formatK(contextStats.estimatedTokens)}/{formatK(contextStats.contextWindow)}
                </span>
              </button>
            )}

            {streaming ? (
              <div className="flex items-center gap-1.5">
                {pendingSteerCount > 0 && (
                  <span
                    className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300"
                    title="等待注入或排队执行的指令条数"
                  >
                    待注入 {pendingSteerCount}
                  </span>
                )}
                {onSteer && (
                  <>
                    <button
                      type="button"
                      disabled={!input.trim()}
                      onClick={() => {
                        const text = input.trim();
                        if (!text) return;
                        onInputChange('');
                        void onSteer(text, 'steer');
                      }}
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium disabled:opacity-35 transition"
                      title="在下一步工具/模型边界立即注入引导约束，无需中断当前任务"
                    >
                      <CornerDownRight className="w-3.5 h-3.5" />
                      插话
                    </button>
                    <button
                      type="button"
                      disabled={!input.trim()}
                      onClick={() => {
                        const text = input.trim();
                        if (!text) return;
                        onInputChange('');
                        void onSteer(text, 'follow_up');
                      }}
                      className="inline-flex items-center gap-1 h-8 px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-200 text-xs font-medium disabled:opacity-35 transition"
                      title="将新任务排入队列，待本轮任务结束后自动继续执行"
                    >
                      <ListPlus className="w-3.5 h-3.5" />
                      排队
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={onStop}
                  className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center hover:opacity-90 transition"
                  title="停止生成"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={onSend}
                disabled={(!input.trim() && attachments.length === 0) || uploading}
                className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 disabled:opacity-30 flex items-center justify-center hover:opacity-90 transition"
                title="发送"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
