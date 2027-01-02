import { LoadStatus } from '../LoadStatus';
import { type DomainState } from '../../services/httpClient';
import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Trash2, X } from 'lucide-react';
import type { SubagentMode, SubagentRoleProfile } from '@harness/api-contracts';
import { agentsApi } from '../../services/workbenchApi';

export function SubagentRolesPane({
  onToast,
}: {
  onToast: (msg: string, err?: boolean) => void;
}) {
  const [roles, setRoles] = useState<SubagentRoleProfile[]>([]);
  const [loadState, setLoadState] = useState<DomainState>();
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [mode, setMode] = useState<SubagentMode>('read_only');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [toolsText, setToolsText] = useState('read_file, grep_search, glob_files');

  const loadRoles = useCallback(async () => {
    setLoading(true);
    try {
      const res = await agentsApi.listRoles();
      setRoles(res.data);
      setLoadState(res);
      return res;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  async function handleSave() {
    if (!name.trim()) return;
    const slug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const id = `role_${slug || Date.now().toString(36)}`.slice(0, 64);
    try {
      await agentsApi.saveRole({
        id,
        name: name.trim(),
        description: description.trim() || name.trim(),
        mode,
        systemPrompt: systemPrompt.trim() || `你是专注于 ${name.trim()} 的子代理。`,
        allowedTools: toolsText
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
        maxSteps: mode === 'writable_worktree' ? 24 : 10,
        timeoutMs: mode === 'writable_worktree' ? 240_000 : 90_000,
      });
      setCreating(false);
      setName('');
      setDescription('');
      setSystemPrompt('');
      const result = await loadRoles();
      if (!result.data.some(role => role.id === id && role.mode === mode)) throw new Error('未能确认角色配置已生效');
      onToast('已保存子代理角色配置');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handleDelete(id: string) {
    try {
      await agentsApi.deleteRole(id);
      const result = await loadRoles();
      if (result.source !== 'live' || result.data.some(role => role.id === id)) throw new Error('未能确认角色已删除');
      onToast('已删除自定义角色');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  return (
    <div className="max-w-4xl mx-auto px-6 py-7 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">子代理角色</h2>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            配置只读或独立 Worktree 可写子代理角色与工具白名单。
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button data-oa-tip="" aria-label="刷新角色列表"
            type="button"
            onClick={() => void loadRoles()}
            className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {loadState?.source === 'live' && (
            <button
              type="button"
              onClick={() => setCreating(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
            >
              <Plus className="w-3.5 h-3.5" />
              新建角色
            </button>
          )}
        </div>
      </div>

      {creating && (
        <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-5 space-y-3 text-xs">
          <div className="flex items-center justify-between font-semibold text-sm">
            <span>新建子代理角色</span>
            <button data-oa-tip="" aria-label="取消创建角色" type="button" onClick={() => setCreating(false)} className="text-zinc-400 hover:text-zinc-700">
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="角色标识（如 architect / security_reviewer）"
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
            />
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as SubagentMode)}
              className="rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2"
            >
              <option value="read_only">只读调研（无写入副作用）</option>
              <option value="writable_worktree">独立 Worktree 可写隔离</option>
            </select>
          </div>
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="简述角色职责"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2"
          />
          <input
            value={toolsText}
            onChange={(e) => setToolsText(e.target.value)}
            placeholder="允许工具白名单（逗号分隔）"
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent px-3 py-2 font-mono"
          />
          <textarea
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
            rows={3}
            placeholder="角色系统提示词约束..."
            className="w-full rounded-xl border border-zinc-200 dark:border-zinc-700 bg-transparent p-3"
          />
          <div className="flex justify-end">
            <button
              type="button"
              disabled={!name.trim()}
              onClick={() => void handleSave()}
              className="px-4 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium disabled:opacity-40"
            >
              保存角色
            </button>
          </div>
        </div>
      )}

      {loadState?.source !== 'live' ? (
        <LoadStatus label="子代理角色" state={loadState} retry={loadRoles} />
      ) : (
        <div className="grid sm:grid-cols-2 gap-3.5">
          {roles.map((role) => (
            <div
              key={role.id}
              className="rounded-2xl border border-zinc-200/90 dark:border-zinc-800 bg-white dark:bg-[#16161a] p-4 space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-sm text-zinc-900 dark:text-zinc-100">{role.name}</span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] px-2 py-0.5 rounded-full font-medium bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                    {role.mode === 'writable_worktree' ? '可写 Worktree' : '只读'}
                  </span>
                  {!role.builtIn && (
                    <button
                      type="button"
                      onClick={() => void handleDelete(role.id)}
                      className="p-1 rounded-md text-zinc-400 hover:text-rose-500"
                      aria-label="删除自定义角色" data-oa-tip=""
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">{role.description}</p>
              <div className="flex flex-wrap gap-1">
                {role.allowedTools.map((tool) => (
                  <span
                    key={tool}
                    className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
                  >
                    {tool}
                  </span>
                ))}
              </div>
              <div className="pt-1 border-t border-zinc-100 dark:border-zinc-800/80 flex items-center justify-between text-[11px] text-zinc-400 tabular-nums">
                <span>
                  {role.maxSteps ? `上限 ${role.maxSteps} 步` : '步数不限'}
                  {role.timeoutMs ? ` / ${Math.round(role.timeoutMs / 1000)}s` : ''}
                </span>
                <span>推理: {role.defaultEffort || '跟随主模型'}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
