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
  Sparkles,
  Sun,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { ChatSession } from '../../api';
import type { PageKey, RightDrawerTab } from '../../state/useWorkbenchUI';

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
  contractMock,
  onClose,
  onNewChat,
  onSelectSession,
  onSelectPage,
  onOpenDrawerTab,
  onToggleDark,
  onToggleContractMock,
  onOpenOnboarding,
}: {
  open: boolean;
  sessions: ChatSession[];
  dark: boolean;
  contractMock: boolean;
  onClose: () => void;
  onNewChat: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectPage: (page: PageKey) => void;
  onOpenDrawerTab: (tab: RightDrawerTab) => void;
  onToggleDark: () => void;
  onToggleContractMock: () => void;
  onOpenOnboarding: () => void;
}) {
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery('');
      setIdx(0);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const base: PaletteAction[] = [
      { id: 'new-chat', group: '快速操作', label: '新建任务会话', icon: Plus, run: onNewChat },
      { id: 'drawer-changes', group: '右侧工作台', label: '打开变更审阅与文件', hint: '/diff', icon: GitCompareArrows, run: () => onOpenDrawerTab('changes') },
      { id: 'drawer-browser', group: '右侧工作台', label: '打开实时浏览器预览', hint: '/browser', icon: Globe, run: () => onOpenDrawerTab('browser') },
      { id: 'drawer-tasks', group: '右侧工作台', label: '打开进程与多代理监控', hint: '/tasks', icon: Terminal, run: () => onOpenDrawerTab('tasks') },
      { id: 'drawer-insights', group: '右侧工作台', label: '打开契约与演进洞察', hint: '/insights', icon: Activity, run: () => onOpenDrawerTab('insights') },
      { id: 'nav-tools', group: '导航视图', label: '工具、插件、子代理与 A2A 生态', icon: Wrench, run: () => onSelectPage('tools') },
      { id: 'nav-notes', group: '导航视图', label: '记忆与领域知识库', icon: BookOpen, run: () => onSelectPage('notes') },
      { id: 'nav-settings', group: '导航视图', label: '模型供应商、设备与评测设置', icon: Settings, run: () => onSelectPage('settings') },
      {
        id: 'toggle-mock',
        group: '研发辅助',
        label: contractMock ? '关闭契约预览数据（仅实时后端）' : '开启契约预览数据（预览 Track 2-7 界面）',
        hint: '/mock',
        icon: Sparkles,
        run: onToggleContractMock,
      },
      { id: 'toggle-theme', group: '外观与引导', label: dark ? '切换为浅色主题' : '切换为深色主题', icon: dark ? Sun : Moon, run: onToggleDark },
      { id: 'onboarding', group: '外观与引导', label: '打开快速上手引导', icon: Compass, run: onOpenOnboarding },
    ];

    const sessionItems: PaletteAction[] = sessions.slice(0, 12).map((s) => ({
      id: `sess-${s.id}`,
      group: '切换会话',
      label: s.title,
      hint: s.workspaceDir,
      icon: MessageSquare,
      run: () => onSelectSession(s.id),
    }));

    const all = [...base, ...sessionItems];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        (a.hint ?? '').toLowerCase().includes(q),
    );
  }, [
    query,
    sessions,
    dark,
    contractMock,
    onNewChat,
    onSelectSession,
    onSelectPage,
    onOpenDrawerTab,
    onToggleDark,
    onToggleContractMock,
    onOpenOnboarding,
  ]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] px-4 bg-black/40 backdrop-blur-[2px]"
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
            placeholder="搜索命令、面板或任务会话..."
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
                      ? 'bg-indigo-50 dark:bg-indigo-500/15 text-indigo-700 dark:text-indigo-200'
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
