import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BookOpen,
  Compass,
  GitCompareArrows,
  Globe,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { ChatSession } from '../../api';
import type { PageKey, RightDrawerTab } from '../../state/useWorkbenchUI';
import { useExtensionRegistry } from '../../extensions/useExtensionRegistry';

interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: typeof Search;
  run: () => void;
}

export function CommandPalette({
  open,
  sessions,
  dark,
  onClose,
  onNewChat,
  onSelectSession,
  onSelectPage,
  onOpenDrawerTab,
  onToggleDark,
  onOpenOnboarding,
}: {
  open: boolean;
  sessions: ChatSession[];
  dark: boolean;
  onClose: () => void;
  onNewChat: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectPage: (page: PageKey) => void;
  onOpenDrawerTab: (tab: RightDrawerTab) => void;
  onToggleDark: () => void;
  onOpenOnboarding: () => void;
}) {
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);
  const extSnapshot = useExtensionRegistry();

  useEffect(() => {
    if (open) {
      setQuery('');
      setIdx(0);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const base: PaletteAction[] = [
      { id: 'new-chat', group: '操作', label: '新建会话', icon: Plus, run: onNewChat },
      { id: 'drawer-changes', group: '面板', label: '变更与文件', hint: '/diff', icon: GitCompareArrows, run: () => onOpenDrawerTab('changes') },
      { id: 'drawer-browser', group: '面板', label: '浏览器', hint: '/browser', icon: Globe, run: () => onOpenDrawerTab('browser') },
      { id: 'drawer-tasks', group: '面板', label: '进程与代理', hint: '/tasks', icon: Terminal, run: () => onOpenDrawerTab('tasks') },
      { id: 'drawer-insights', group: '面板', label: '契约与洞察', hint: '/insights', icon: Activity, run: () => onOpenDrawerTab('insights') },
      { id: 'nav-tools', group: '页面', label: '扩展与插件', icon: Wrench, run: () => onSelectPage('tools') },
      { id: 'nav-notes', group: '页面', label: '记忆与知识', icon: BookOpen, run: () => onSelectPage('notes') },
      { id: 'nav-settings', group: '页面', label: '设置', icon: Settings, run: () => onSelectPage('settings') },
      { id: 'toggle-theme', group: '外观', label: dark ? '浅色主题' : '深色主题', icon: dark ? Sun : Moon, run: onToggleDark },
      { id: 'onboarding', group: '外观', label: '快速引导', icon: Compass, run: onOpenOnboarding },
      ...extSnapshot.paletteCommands.map((cmd) => ({
        id: `ext-${cmd.key}`,
        group: '扩展命令',
        label: cmd.title,
        hint: cmd.subtitle,
        icon: Terminal,
        run: () => {
          void cmd.run();
        },
      })),
    ];

    const q = query.trim().toLowerCase();
    const matchedSessions = (q
      ? sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.workspaceDir.toLowerCase().includes(q) ||
            '切换会话'.includes(q),
        )
      : sessions
    ).slice(0, q ? 40 : 12);

    const sessionItems: PaletteAction[] = matchedSessions.map((s) => ({
      id: `sess-${s.id}`,
      group: '切换会话',
      label: s.title,
      hint: s.workspaceDir,
      icon: MessageSquare,
      run: () => onSelectSession(s.id),
    }));

    const matchedBase = !q
      ? base
      : base.filter(
          (a) =>
            a.label.toLowerCase().includes(q) ||
            a.group.toLowerCase().includes(q) ||
            (a.hint ?? '').toLowerCase().includes(q),
        );
    return [...matchedBase, ...sessionItems];
  }, [
    query,
    sessions,
    dark,
    onNewChat,
    onSelectSession,
    onSelectPage,
    onOpenDrawerTab,
    onToggleDark,
    onOpenOnboarding,
    extSnapshot.paletteCommands,
  ]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  if (!open) return null;

  return (
    <div
      data-oa-overlay-surface="command-palette"
      className="oa-overlay-surface fixed inset-x-0 bottom-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-black/40 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-zinc-100 dark:border-zinc-800">
          <Search className="w-4 h-4 text-zinc-400 shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIdx((i) => (actions.length ? (i + 1) % actions.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIdx((i) => (actions.length ? (i - 1 + actions.length) % actions.length : 0));
              } else if (e.key === 'Enter' && actions[idx]) {
                e.preventDefault();
                actions[idx].run();
                onClose();
              } else if (e.key === 'Escape') {
                onClose();
              }
            }}
            placeholder="搜索命令或会话..."
            className="flex-1 bg-transparent text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none"
            autoFocus
          />
          <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-400">
            ESC
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto py-1.5">
          {actions.length === 0 ? (
            <div className="py-8 text-center text-xs text-zinc-400">没有匹配的命令或会话</div>
          ) : (
            actions.map((item, i) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    item.run();
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-2 text-left text-xs transition ${
                    i === idx
                      ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100'
                      : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5 min-w-0 truncate">
                    <Icon className="w-3.5 h-3.5 shrink-0 opacity-70" />
                    <span className="truncate font-medium">{item.label}</span>
                  </span>
                  <span className="text-[11px] text-zinc-400 shrink-0 max-w-[160px] truncate">
                    {item.hint || item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
