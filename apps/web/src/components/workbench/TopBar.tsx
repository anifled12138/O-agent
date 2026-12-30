import { useState } from 'react';
import {
  Activity,
  Cloud,
  CloudUpload,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Globe,
  History,
  Laptop,
  ListChecks,
  PanelLeft,
  Terminal,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import type { ChatSession, CloudLinkStatus, HealthInfo, RuntimeNodeInfo } from '../../api';
import type { PageKey, RightDrawerTab } from '../../state/useWorkbenchUI';
import { TopbarPluginWidgets } from '../plugins/PluginSlotHost';
import { ExtensionOutlet } from '../../extensions/ExtensionOutlet';

const SESSION_STATUS_BADGE: Partial<Record<ChatSession['status'], { label: string; className: string }>> = {
  running: { label: '运行中', className: 'bg-zinc-900/8 text-zinc-700 dark:bg-zinc-100/12 dark:text-zinc-200' },
  verifying: { label: '验证中', className: 'bg-zinc-900/8 text-zinc-700 dark:bg-zinc-100/12 dark:text-zinc-200' },
  waiting_approval: { label: '待确认', className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  waiting_user: { label: '待回复', className: 'bg-zinc-900/8 text-zinc-700 dark:bg-zinc-100/12 dark:text-zinc-200' },
  waiting_async: { label: '后台运行', className: 'bg-zinc-900/8 text-zinc-700 dark:bg-zinc-100/12 dark:text-zinc-200' },
  budget_exhausted: { label: '已暂停', className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  needs_reconciliation: { label: '待核实', className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  interrupted: { label: '已中断', className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  error: { label: '异常', className: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
};

const DRAWER_BUTTONS: Array<{ id: RightDrawerTab; label: string; icon: typeof Globe }> = [
  { id: 'changes', label: '变更', icon: GitCompareArrows },
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'tasks', label: '进程', icon: Terminal },
  { id: 'insights', label: '洞察', icon: Activity },
];

export function TopBar({
  page,
  sidebarOpen = true,
  activeSession,
  nodes,
  health,
  cloudLink,
  rightOpen,
  rightTab,
  timelineOpen,
  topbarWidgets = [],
  activeTopbarWidgetKey = null,
  activePluginTitle = null,
  onToggleSidebar,
  onSelectPage,
  onOpenDrawerTab,
  onManageBranch,
  onOpenTimeline,
  onSaveWorkspace,
  onSwitchNode,
  onHandoff,
  onClickTopbarWidget,
}: {
  page: PageKey;
  sidebarOpen?: boolean;
  activeSession: ChatSession | null;
  nodes: RuntimeNodeInfo[];
  health: HealthInfo | null;
  cloudLink: CloudLinkStatus | null;
  rightOpen: boolean;
  rightTab: RightDrawerTab;
  timelineOpen: boolean;
  topbarWidgets?: MountedUiPanelView[];
  activeTopbarWidgetKey?: string | null;
  activePluginTitle?: string | null;
  onToggleSidebar: () => void;
  onSelectPage?: (page: PageKey) => void;
  onOpenDrawerTab: (tab: RightDrawerTab) => void;
  onManageBranch: () => void;
  onOpenTimeline: () => void;
  onSaveWorkspace: (dir: string) => Promise<void>;
  onSwitchNode: (nodeId: string) => Promise<void>;
  onHandoff: () => Promise<void>;
  onClickTopbarWidget?: (panel: MountedUiPanelView) => void;
}) {
  const [editingWs, setEditingWs] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const isWinDesktop = Boolean(
    typeof window !== 'undefined' && window.oDesktop?.isDesktop && window.oDesktop.platform === 'win32',
  );
  const isMacDesktop = Boolean(
    typeof window !== 'undefined' && window.oDesktop?.isDesktop && window.oDesktop.platform === 'darwin',
  );

  const activeNode = nodes.find((n) => n.nodeId === (activeSession?.executionNodeId ?? health?.runtime.nodeId));
  const doneSteps = activeSession?.planSteps.filter((s) => s.status === 'done').length ?? 0;
  const totalSteps = activeSession?.planSteps.length ?? 0;

  async function handlePickWorkspace() {
    if (!activeSession) return;
    if (window.oDesktop?.isDesktop) {
      const picked = await window.oDesktop.pickDirectory();
      if (picked) await onSaveWorkspace(picked);
      return;
    }
    setWsInput(activeSession.workspaceDir);
    setEditingWs(true);
  }

  return (
    <header
      data-oa-region="topbar"
      className={`oa-header-surface oa-titlebar-drag select-none h-12 px-3.5 ${
        isWinDesktop ? 'pr-[140px]' : ''
      } ${!sidebarOpen && isMacDesktop ? 'pl-[76px]' : ''} border-b border-zinc-200/80 dark:border-zinc-800/90 flex items-center justify-between gap-3 shrink-0 bg-[#f7f7f8] dark:bg-[#0b0b0e]`}
    >
      {/* Left: Sidebar toggle + Session context */}
      <div data-oa-region="topbar-left" className="flex items-center gap-2 min-w-0">
        <ExtensionOutlet region="topbar-left" position="before" />
        {!sidebarOpen && (
          <button
            type="button"
            aria-label="返回对话"
            title="O-Agent"
            onClick={() => onSelectPage?.('chat')}
            className="inline-flex items-center justify-center p-1 rounded-lg hover:bg-zinc-200/50 dark:hover:bg-zinc-800/50 transition shrink-0"
          >
            <span className="w-6 h-6 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center text-xs font-bold shadow-2xs">
              O
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label="切换侧边栏"
          className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        {page === 'plugin' && activePluginTitle && (
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[13px] font-semibold tracking-tight truncate">{activePluginTitle}</span>
            <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 font-medium">
              扩展
            </span>
          </div>
        )}

        {page === 'chat' && (
          <div className="flex items-center gap-2 min-w-0">
            {activeSession?.activeBranchId && (
              <button
                type="button"
                onClick={onManageBranch}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 px-2.5 py-1 text-[11px] font-medium focus-visible:outline-2 focus-visible:outline-zinc-500"
                title={`管理分支 ${activeSession.activeBranchId}`}
              >
                <GitBranch className="size-3.5" />
                分支
                <span className="font-mono">{activeSession.activeBranchId.slice(-6)}</span>
              </button>
            )}
            <span className="text-[13px] font-semibold tracking-tight truncate max-w-[200px] sm:max-w-[260px]">
              {activeSession?.title ?? '新任务'}
            </span>

            {activeSession && SESSION_STATUS_BADGE[activeSession.status] && (
              <span
                className={`shrink-0 text-[10px] px-2 py-0.5 rounded-full font-medium ${
                  SESSION_STATUS_BADGE[activeSession.status]!.className
                }`}
              >
                {SESSION_STATUS_BADGE[activeSession.status]!.label}
              </span>
            )}

            {totalSteps > 0 && (
              <button
                type="button"
                onClick={() => onOpenDrawerTab('insights')}
                className="hidden sm:inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800/90 text-[11px] tabular-nums text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200/70 dark:hover:bg-zinc-700/70 transition shrink-0"
                title="查看任务计划与 DAG 检查点"
              >
                <ListChecks className="w-3 h-3 text-zinc-500 dark:text-zinc-400" />
                <span>
                  {doneSteps}/{totalSteps}
                </span>
              </button>
            )}

            {activeSession &&
              (editingWs ? (
                <div className="flex items-center gap-1">
                  <input
                    value={wsInput}
                    onChange={(e) => setWsInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        void onSaveWorkspace(wsInput).then(() => setEditingWs(false));
                      }
                      if (e.key === 'Escape') setEditingWs(false);
                    }}
                    className="text-xs font-mono px-2 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 w-56"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => void onSaveWorkspace(wsInput).then(() => setEditingWs(false))}
                    className="text-xs text-zinc-900 dark:text-zinc-100 px-1.5 font-medium"
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingWs(false)}
                    className="text-xs text-zinc-400"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void handlePickWorkspace()}
                  className="hidden lg:inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-zinc-100/80 dark:bg-zinc-900 text-[11px] font-mono text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200 max-w-[220px] truncate transition"
                  title={activeSession.workspaceDir}
                >
                  <FolderOpen className="w-3 h-3 shrink-0" />
                  <span className="truncate">{activeSession.workspaceDir}</span>
                </button>
              ))}
          </div>
        )}
      </div>

      {/* Right: Workbench Drawer Quick Tabs + Runtime Node */}
      <div className="flex items-center gap-1.5 min-w-0 max-w-full overflow-x-auto">
        {onClickTopbarWidget && (
          <TopbarPluginWidgets
            widgets={topbarWidgets}
            activeWidgetKey={activeTopbarWidgetKey}
            onClickWidget={onClickTopbarWidget}
          />
        )}

        {page === 'chat' && activeSession && (
          <div className="inline-flex items-center p-0.5 rounded-lg bg-zinc-100/90 dark:bg-zinc-900 border border-zinc-200/70 dark:border-zinc-800">
            {DRAWER_BUTTONS.map(({ id, label, icon: Icon }) => {
              const active = rightOpen && rightTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onOpenDrawerTab(id)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition ${
                    active
                      ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-2xs'
                      : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200'
                  }`}
                  title={`打开右侧「${label}」面板`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span className="hidden xl:inline">{label}</span>
                </button>
              );
            })}
          </div>
        )}

        {page === 'chat' && activeSession && (
          <>
            <button
              type="button"
              onClick={onOpenTimeline}
              className={`p-1.5 rounded-lg border transition ${
                timelineOpen
                  ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                  : 'border-zinc-200/80 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
              title="执行轨迹时间轴"
            >
              <History className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void onHandoff()}
              className="hidden md:inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-zinc-200/80 dark:border-zinc-800 text-[11px] text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition"
              title={
                health?.runtime.kind === 'local' && cloudLink?.state === 'connected'
                  ? '同步对话与工作区至云端'
                  : '复制会话与工作区快照'
              }
            >
              <CloudUpload className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">
                {health?.runtime.kind === 'local' && cloudLink?.state === 'connected' ? '推云端' : '复制'}
              </span>
            </button>
          </>
        )}

        {/* Desktop / Cloud Runtime Indicator */}
        {activeSession && nodes.length > 1 ? (
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-100 dark:bg-zinc-900 text-[11px] text-zinc-700 dark:text-zinc-200 border border-zinc-200/70 dark:border-zinc-800">
            {activeNode?.kind === 'cloud' ? (
              <Cloud className="w-3 h-3 text-zinc-500 shrink-0" />
            ) : (
              <Laptop className="w-3 h-3 text-zinc-500 shrink-0" />
            )}
            <select
              value={activeSession.executionNodeId}
              onChange={(e) => void onSwitchNode(e.target.value)}
              className="bg-transparent text-[11px] focus:outline-none cursor-pointer"
              title="切换执行节点"
            >
              {nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId} disabled={n.status === 'offline'}>
                  {n.name}
                  {n.status === 'offline' ? ' (离线)' : ''}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-100/90 dark:bg-zinc-900 text-[11px] text-zinc-600 dark:text-zinc-300">
            {activeNode?.kind === 'cloud' ? (
              <Cloud className="w-3 h-3 text-zinc-500" />
            ) : (
              <Laptop className="w-3 h-3 text-zinc-500" />
            )}
            <span className="hidden sm:inline max-w-[120px] truncate">
              {activeNode?.name ?? (health?.runtime.kind === 'cloud' ? '云端' : '本机')}
            </span>
          </div>
        )}
        <ExtensionOutlet region="topbar-actions" position="after" className="inline-flex items-center gap-1.5" />
      </div>
    </header>
  );
}
