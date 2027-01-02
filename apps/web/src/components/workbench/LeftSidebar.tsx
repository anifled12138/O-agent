import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Compass,
  GitBranch,
  LogOut,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import { getAuthToken, clearAuthToken, type ChatSession, type HealthInfo, type RuntimeNodeInfo } from '../../api';
import { RemoteNodeSessionsSection } from '../RemoteNodeSessionsSection';
import { resolvePluginIcon } from '../plugins/pluginIconMap';
import { ExtensionOutlet } from '../../extensions/ExtensionOutlet';
import { useExtensionRegistry } from '../../extensions/useExtensionRegistry';
import type { PageKey } from '../../state/useWorkbenchUI';

const SESSION_STATUS_LABEL: Partial<Record<ChatSession['status'], string>> = {
  running: '运行中',
  verifying: '验证中',
  waiting_approval: '待确认',
  waiting_user: '待回复',
  waiting_async: '后台运行',
  budget_exhausted: '已暂停',
  needs_reconciliation: '待核实',
  interrupted: '已中断',
  error: '异常',
};

function sessionDotClass(status: ChatSession['status']): string {
  switch (status) {
    case 'running':
    case 'verifying':
    case 'waiting_user':
    case 'waiting_async':
      return 'bg-zinc-900 dark:bg-zinc-100 animate-pulse';
    case 'waiting_approval':
    case 'budget_exhausted':
    case 'needs_reconciliation':
    case 'interrupted':
      return 'bg-amber-500';
    case 'error':
      return 'bg-rose-500';
    default:
      return 'bg-zinc-300 dark:bg-zinc-700';
  }
}

export function LeftSidebar({
  page,
  sessions,
  activeSessionId,
  nodes,
  health,
  toolsCount,
  notesCount,
  dark,
  sidebarPanels = [],
  activePluginPage = null,
  onSelectPage,
  onSelectPluginPage,
  onSelectSession,
  onNewChat,
  onRenameSession,
  onDeleteSession,
  onOpenCommandPalette,
  onOpenOnboarding,
  onToggleDark,
  onLockAuth,
  onImportedRemoteSession,
  onToast,
}: {
  page: PageKey;
  sessions: ChatSession[];
  activeSessionId: string | null;
  nodes: RuntimeNodeInfo[];
  health: HealthInfo | null;
  toolsCount: number;
  notesCount: number;
  dark: boolean;
  sidebarPanels?: MountedUiPanelView[];
  activePluginPage?: { pluginId: string; panelId: string } | null;
  onSelectPage: (page: PageKey) => void;
  onSelectPluginPage?: (pluginId: string, panelId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onNewChat: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<void> | void;
  onDeleteSession: (sessionId: string) => void;
  onOpenCommandPalette: () => void;
  onOpenOnboarding: () => void;
  onToggleDark: () => void;
  onLockAuth: () => void;
  onImportedRemoteSession: (sessionId: string) => void;
  onToast: (msg: string, err?: boolean) => void;
}) {
  const extSnapshot = useExtensionRegistry();
  const [contextMenu, setContextMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const menuRef = useRef<HTMLDivElement | null>(null);
  const isMacDesktop = Boolean(
    typeof window !== 'undefined' && window.oDesktop?.isDesktop && window.oDesktop.platform === 'darwin',
  );

  useEffect(() => {
    if (!contextMenu) return;
    function onDocMouseDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setContextMenu(null);
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [contextMenu]);

  function startRename(session: ChatSession) {
    setContextMenu(null);
    setEditingSessionId(session.id);
    setEditingTitle(session.title);
  }

  function commitRename(session: ChatSession) {
    const clean = editingTitle.trim();
    setEditingSessionId(null);
    if (!clean || clean === session.title) return;
    void onRenameSession(session.id, clean);
  }

  return (
    <aside
      data-oa-region="sidebar"
      className="oa-sidebar-surface fixed md:relative inset-y-0 left-0 z-40 md:z-10 w-[260px] shrink-0 border-r border-zinc-200/90 dark:border-zinc-800/90 bg-[#f7f7f8] dark:bg-[#0b0b0e] flex flex-col"
    >
      {/* Brand Logo + Search Icon (Unified Frameless Titlebar Region) */}
      <div
        data-oa-region="sidebar-header"
        className={`oa-titlebar-drag select-none h-12 px-3 ${isMacDesktop ? 'pl-[76px]' : ''} flex items-center justify-between shrink-0`}
      >
        <button
          type="button"
          aria-label="返回对话"
          title="O-Agent"
          onClick={() => onSelectPage('chat')}
          className="inline-flex items-center justify-center p-1 rounded-lg hover:bg-zinc-200/50 dark:hover:bg-zinc-800/50 transition"
        >
          <span className="w-6 h-6 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center text-xs font-bold shadow-2xs">
            O
          </span>
        </button>
        <button
          type="button"
          onClick={onOpenCommandPalette}
          aria-label="搜索"
          data-oa-tip="搜索 (Ctrl K)"
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70 transition"
        >
          <Search className="w-4 h-4" />
        </button>
      </div>

      {/* Primary New Task Button */}
      <div className="px-2 pb-2 shrink-0">
        <button
          type="button"
          onClick={onNewChat}
          className="w-full h-9 flex items-center justify-center gap-1.5 px-2.5 rounded-lg bg-white/85 dark:bg-zinc-900/85 border border-zinc-200/85 dark:border-zinc-800/90 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700 transition shadow-2xs"
        >
          <Plus className="w-3.5 h-3.5 shrink-0" />
          <span>新任务</span>
        </button>
      </div>

      {/* Session List */}
      <div data-oa-region="sidebar-sessions" className="flex-1 overflow-y-auto px-2 py-1 space-y-0.5">
        <ExtensionOutlet region="sidebar-sessions" position="before" dark={dark} />
        <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-zinc-500 dark:text-zinc-400">
          会话
        </div>
        {sessions.length === 0 ? (
          <div className="px-3 py-6 text-xs text-zinc-400">暂无会话</div>
        ) : (
          sessions.map((s) => {
            const isSelected = page === 'chat' && activeSessionId === s.id;
            const isEditing = editingSessionId === s.id;
            return (
              <div
                key={s.id}
                onClick={() => {
                  if (!isEditing) onSelectSession(s.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  const menuW = 148;
                  const menuH = 88;
                  const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
                  const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
                  setContextMenu({ sessionId: s.id, x, y });
                }}
                className={`group flex min-h-9 items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs cursor-pointer transition ${
                  isSelected
                    ? 'bg-zinc-200/80 dark:bg-zinc-800/90 text-zinc-950 dark:text-white font-medium'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/45 dark:hover:bg-zinc-800/45'
                }`}
              >
                <span className="inline-flex items-center gap-2 min-w-0 flex-1">
                  <span title={SESSION_STATUS_LABEL[s.status]} className={`w-1.5 h-1.5 rounded-full shrink-0 ${sessionDotClass(s.status)}`} />
                  {isEditing ? (
                    <input
                      type="text"
                      aria-label="编辑会话标题"
                      value={editingTitle}
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={() => commitRename(s)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename(s);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingSessionId(null);
                        }
                      }}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      className="w-full min-w-0 px-1.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-600 text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-1 focus:ring-zinc-400 dark:focus:ring-zinc-500"
                    />
                  ) : (
                    <>
                      <span className="truncate">{s.title}</span>
                      {s.activeBranchId && (
                        <GitBranch className="w-3 h-3 text-zinc-500 shrink-0" />
                      )}
                    </>
                  )}
                </span>
                {!isEditing && (
                  <button data-oa-tip="删除会话"
                    type="button"
                    aria-label={`删除会话 ${s.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteSession(s.id);
                    }}
                    className="oa-hover-actions p-1 rounded text-zinc-400 hover:text-rose-500 transition shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })
        )}

        {nodes
          .filter((n) => n.sessionTransfer && n.nodeId !== health?.runtime.nodeId && n.status !== 'offline')
          .map((rn) => (
            <RemoteNodeSessionsSection
              key={rn.nodeId}
              remoteNode={rn}
              onImported={onImportedRemoteSession}
              onToast={onToast}
            />
          ))}

        {(sidebarPanels.length > 0 || extSnapshot.sidebarPages.length > 0) && onSelectPluginPage && (
          <div className="pt-3 space-y-0.5">
            <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              扩展面板
            </div>
            {extSnapshot.sidebarPages.map((ep) => {
              const Icon = resolvePluginIcon(ep.icon);
              const isSelected =
                page === 'plugin' &&
                activePluginPage?.pluginId === `ext:${ep.extensionId}` &&
                activePluginPage?.panelId === ep.id;
              return (
                <button
                  key={ep.key}
                  type="button"
                  onClick={() => onSelectPluginPage(`ext:${ep.extensionId}`, ep.id)}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs transition ${
                    isSelected
                      ? 'bg-zinc-200/80 dark:bg-zinc-800/90 text-zinc-950 dark:text-white font-medium'
                      : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/45 dark:hover:bg-zinc-800/45'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0 truncate">
                    <Icon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    <span className="truncate">{ep.title}</span>
                  </span>
                </button>
              );
            })}
            {sidebarPanels.map((panel) => {
              const Icon = resolvePluginIcon(panel.icon);
              const isSelected =
                page === 'plugin' &&
                activePluginPage?.pluginId === panel.pluginId &&
                activePluginPage?.panelId === panel.panelId;
              return (
                <button
                  key={`${panel.pluginId}:${panel.panelId}`}
                  type="button"
                  onClick={() => onSelectPluginPage(panel.pluginId, panel.panelId)}
                  className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs transition ${
                    isSelected
                      ? 'bg-zinc-200/80 dark:bg-zinc-800/90 text-zinc-950 dark:text-white font-medium'
                      : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/45 dark:hover:bg-zinc-800/45'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0 truncate">
                    <Icon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    <span className="truncate">{panel.title}</span>
                  </span>
                  <span className="text-[10px] font-mono text-zinc-400 shrink-0">v{panel.version}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom Minimal Navigation */}
      <div data-oa-region="sidebar-footer" className="p-2 border-t border-zinc-200/80 dark:border-zinc-800/90 space-y-0.5 text-xs shrink-0">
        <ExtensionOutlet region="sidebar-footer" position="before" dark={dark} />

        <button
          type="button"
          onClick={() => onSelectPage('tools')}
          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition ${
            page === 'tools'
              ? 'bg-zinc-200/75 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
              : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <Wrench className="w-3.5 h-3.5" />
            扩展
          </span>
          <span className="text-[11px] tabular-nums text-zinc-400">{toolsCount}</span>
        </button>

        <button
          type="button"
          onClick={() => onSelectPage('notes')}
          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg transition ${
            page === 'notes'
              ? 'bg-zinc-200/75 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
              : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <BookOpen className="w-3.5 h-3.5" />
            知识
          </span>
          <span className="text-[11px] tabular-nums text-zinc-400">{notesCount}</span>
        </button>

        <div className="flex items-center gap-1 pt-0.5">
          <button
            type="button"
            onClick={() => onSelectPage('settings')}
            className={`flex-1 flex items-center gap-2 px-2.5 py-1.5 rounded-lg transition ${
              page === 'settings'
                ? 'bg-zinc-200/75 dark:bg-zinc-800 font-medium text-zinc-950 dark:text-white'
                : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/40 dark:hover:bg-zinc-800/40'
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            设置
          </button>
          <button
            type="button"
            onClick={onOpenOnboarding}
            className="p-1.5 rounded-lg text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70 transition"
            aria-label="快速上手引导" data-oa-tip=""
          >
            <Compass className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onToggleDark}
            className="p-1.5 rounded-lg text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70 transition"
            aria-label="切换浅色或深色主题" data-oa-tip=""
          >
            {dark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
          {Boolean(getAuthToken()) && (
            <button
              type="button"
              onClick={() => {
                clearAuthToken();
                onLockAuth();
              }}
              className="p-1.5 rounded-lg text-zinc-600 dark:text-zinc-300 hover:text-rose-500 hover:bg-zinc-200/50 dark:hover:bg-zinc-800 transition"
              aria-label="锁定并退出访问口令" data-oa-tip=""
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <ExtensionOutlet region="sidebar-footer" position="after" dark={dark} />
      </div>

      {/* Right-click Session Context Menu */}
      {contextMenu && (() => {
        const target = sessions.find((item) => item.id === contextMenu.sessionId);
        if (!target) return null;
        return (
          <div
            ref={menuRef}
            role="menu"
            aria-label="会话操作菜单"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            className="fixed z-50 w-36 rounded-xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-2xl p-1 text-xs"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => startRename(target)}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
            >
              <Pencil className="w-3.5 h-3.5 text-zinc-400" />
              重命名
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setContextMenu(null);
                onDeleteSession(target.id);
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition"
            >
              <Trash2 className="w-3.5 h-3.5" />
              删除会话
            </button>
          </div>
        );
      })()}
    </aside>
  );
}
