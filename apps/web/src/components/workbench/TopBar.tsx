import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  Cloud,
  CloudUpload,
  Copy,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Globe,
  History,
  Laptop,
  MoreHorizontal,
  PanelLeft,
  Radio,
  Terminal,
} from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import type { ChatSession, CloudLinkStatus, HealthInfo, RuntimeNodeInfo } from '../../api';
import type { PageKey, RightDrawerTab } from '../../state/useWorkbenchUI';
import { TopbarPluginWidgets } from '../plugins/PluginSlotHost';
import { ExtensionOutlet } from '../../extensions/ExtensionOutlet';

const WORKBENCH_MENU_ITEMS: Array<{
  id: RightDrawerTab;
  label: string;
  description: string;
  icon: typeof Globe;
}> = [
  { id: 'changes', label: '文件变更', description: '查看本轮工作区修改与 Diff', icon: GitCompareArrows },
  { id: 'browser', label: '浏览器', description: '实时预览网页与人工接管', icon: Globe },
  { id: 'tasks', label: '后台任务', description: '查看运行中的后台命令与子代理', icon: Terminal },
  { id: 'insights', label: '任务详情', description: '任务步骤、验收、学习记录与分支', icon: Activity },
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
  onOpenCloudSettings,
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
  onOpenCloudSettings?: () => void;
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
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [hoverTip, setHoverTip] = useState<{ label: string; centerX: number; top: number } | null>(null);
  const [tipVisible, setTipVisible] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);
  const deviceMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const isWinDesktop = Boolean(
    typeof window !== 'undefined' && window.oDesktop?.isDesktop && window.oDesktop.platform === 'win32',
  );
  const isMacDesktop = Boolean(
    typeof window !== 'undefined' && window.oDesktop?.isDesktop && window.oDesktop.platform === 'darwin',
  );

  useEffect(() => {
    if (!deviceMenuOpen && !moreMenuOpen) return;
    function onDocMouseDown(e: MouseEvent) {
      if (deviceMenuOpen && deviceMenuRef.current && !deviceMenuRef.current.contains(e.target as Node)) {
        setDeviceMenuOpen(false);
      }
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setDeviceMenuOpen(false);
        setMoreMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [deviceMenuOpen, moreMenuOpen]);

  function showIconTip(target: HTMLElement, label: string) {
    const rect = target.getBoundingClientRect();
    const hostRect = headerRef.current?.getBoundingClientRect();
    const centerX = rect.left - (hostRect?.left ?? 0) + rect.width / 2;
    const top = rect.bottom - (hostRect?.top ?? 0) + 6;
    setHoverTip({ label, centerX, top });
    setTipVisible(true);
  }

  function hideIconTip() {
    setTipVisible(false);
  }

  const activeNode = nodes.find((n) => n.nodeId === (activeSession?.executionNodeId ?? health?.runtime.nodeId));
  const isCloudConnected = health?.runtime.kind === 'local' && cloudLink?.state === 'connected';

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
      ref={headerRef}
      data-oa-region="topbar"
      className={`oa-header-surface oa-titlebar-drag relative z-20 select-none h-12 px-3.5 ${
        isWinDesktop ? 'pr-[140px]' : ''
      } ${!sidebarOpen && isMacDesktop ? 'pl-[76px]' : ''} flex items-center justify-between gap-3 shrink-0 bg-[#f7f7f8] dark:bg-[#0b0b0e]`}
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
          className="p-1.5 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70 transition"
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

      {/* Right: Icon-only Workbench Actions + Sliding Hover Label + Device/Cloud Popover */}
      <div
        className="flex items-center gap-1 shrink-0"
        onMouseLeave={hideIconTip}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) hideIconTip();
        }}
      >
        {onClickTopbarWidget && (
          <TopbarPluginWidgets
            widgets={topbarWidgets}
            activeWidgetKey={activeTopbarWidgetKey}
            onClickWidget={onClickTopbarWidget}
          />
        )}

        {page === 'chat' && activeSession && (
          <div className="inline-flex items-center gap-0.5">
            <button
              type="button"
              aria-label="文件变更"
              aria-pressed={rightOpen && rightTab === 'changes'}
              onClick={() => onOpenDrawerTab('changes')}
              onMouseEnter={(e) => showIconTip(e.currentTarget, '文件变更')}
              onFocus={(e) => showIconTip(e.currentTarget, '文件变更')}
              className={`inline-flex items-center justify-center w-9 h-9 rounded-lg transition ${
                rightOpen && rightTab === 'changes'
                  ? 'bg-zinc-200/85 dark:bg-zinc-800 text-zinc-950 dark:text-white'
                  : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
              }`}
            >
              <GitCompareArrows className="w-[17px] h-[17px] stroke-[1.75]" />
            </button>

            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                onClick={() => {
                  hideIconTip();
                  setMoreMenuOpen((v) => !v);
                }}
                onMouseEnter={(e) => {
                  if (!moreMenuOpen) showIconTip(e.currentTarget, '更多操作');
                }}
                onFocus={(e) => {
                  if (!moreMenuOpen) showIconTip(e.currentTarget, '更多操作');
                }}
                className={`inline-flex items-center justify-center w-9 h-9 rounded-lg transition ${
                  moreMenuOpen || timelineOpen || (rightOpen && rightTab !== 'changes')
                    ? 'bg-zinc-200/85 dark:bg-zinc-800 text-zinc-950 dark:text-white'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-200/60 dark:hover:bg-zinc-800/70'
                }`}
              >
                <MoreHorizontal className="w-[17px] h-[17px] stroke-[1.75]" />
              </button>

              {moreMenuOpen && (
                <div
                  role="menu"
                  aria-label="工作区工具与检查"
                  className="absolute right-0 top-full mt-2 z-50 w-64 rounded-2xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-2xl p-1.5 text-xs space-y-0.5"
                >
                  <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                    工作区工具
                  </div>
                  {WORKBENCH_MENU_ITEMS.map(({ id, label, description, icon: Icon }) => {
                    const active = rightOpen && rightTab === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onOpenDrawerTab(id);
                        }}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition ${
                          active
                            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                            : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70'
                        }`}
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <Icon className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          <span className="min-w-0">
                            <span className="block truncate">{label}</span>
                            <span className="block text-[10px] text-zinc-400 truncate">{description}</span>
                          </span>
                        </span>
                        {active && <Check className="w-3.5 h-3.5 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                      </button>
                    );
                  })}

                  <div className="border-t border-zinc-100 dark:border-zinc-800 my-1" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenTimeline();
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition ${
                      timelineOpen
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                        : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <History className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      <span className="min-w-0">
                        <span className="block truncate">执行轨迹</span>
                        <span className="block text-[10px] text-zinc-400 truncate">按时间回溯完整过程与分叉</span>
                      </span>
                    </span>
                    {timelineOpen && <Check className="w-3.5 h-3.5 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Unified Device / Cloud Sync / Remote Control Menu */}
        <div ref={deviceMenuRef} className="relative ml-0.5">
          <button
            type="button"
            aria-label="设备与云端同步"
            aria-expanded={deviceMenuOpen}
            onClick={() => {
              hideIconTip();
              setDeviceMenuOpen((v) => !v);
            }}
            onMouseEnter={hideIconTip}
            className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-full text-[11px] font-medium transition border ${
              deviceMenuOpen
                ? 'bg-zinc-200/90 dark:bg-zinc-800 text-zinc-950 dark:text-white border-zinc-300 dark:border-zinc-700'
                : 'bg-white/75 dark:bg-zinc-900/85 text-zinc-700 dark:text-zinc-200 border-zinc-200/80 dark:border-zinc-800 hover:bg-zinc-200/60 dark:hover:bg-zinc-800'
            }`}
          >
            {activeNode?.kind === 'cloud' ? (
              <Cloud className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 shrink-0" />
            ) : (
              <Laptop className="w-3.5 h-3.5 text-zinc-500 dark:text-zinc-400 shrink-0" />
            )}
            <span className="hidden sm:inline max-w-[120px] truncate">
              {activeNode?.name ?? (health?.runtime.kind === 'cloud' ? '云端' : '本机')}
            </span>
            <ChevronDown
              className={`w-3 h-3 text-zinc-400 shrink-0 transition-transform ${deviceMenuOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {deviceMenuOpen && (
            <div
              role="menu"
              aria-label="设备、推送与远程控制"
              className="absolute right-0 top-full mt-2 z-50 w-64 rounded-2xl border border-zinc-200/90 dark:border-zinc-700/80 bg-white dark:bg-[#18181d] shadow-2xl p-1.5 text-xs space-y-1"
            >
              <div className="px-2.5 pt-1 pb-0.5 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                执行设备与远程控制
              </div>
              {nodes.length > 0 ? (
                <div className="space-y-0.5">
                  {nodes.map((n) => {
                    const isCurrent = n.nodeId === (activeSession?.executionNodeId ?? health?.runtime.nodeId);
                    const offline = n.status === 'offline';
                    return (
                      <button
                        key={n.nodeId}
                        type="button"
                        role="menuitem"
                        disabled={offline || !activeSession}
                        onClick={() => {
                          setDeviceMenuOpen(false);
                          if (!isCurrent && activeSession) void onSwitchNode(n.nodeId);
                        }}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-left transition ${
                          isCurrent
                            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium'
                            : 'text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60'
                        } disabled:opacity-50`}
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          {n.kind === 'cloud' ? (
                            <Cloud className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          ) : (
                            <Laptop className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          )}
                          <span className="min-w-0">
                            <span className="block truncate">{n.name}</span>
                            <span className="block text-[10px] text-zinc-400">
                              {offline ? '离线' : n.kind === 'cloud' ? '云端节点' : '本机桌面'}
                            </span>
                          </span>
                        </span>
                        {isCurrent && <Check className="w-3.5 h-3.5 text-zinc-900 dark:text-zinc-100 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="px-2.5 py-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-2">
                  <Laptop className="w-3.5 h-3.5 shrink-0" />
                  <span>当前为本机独立运行</span>
                </div>
              )}

              <div className="border-t border-zinc-100 dark:border-zinc-800 my-1" />

              {activeSession && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDeviceMenuOpen(false);
                    void onHandoff();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-xl text-left text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70 transition"
                >
                  {isCloudConnected ? (
                    <CloudUpload className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  )}
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {isCloudConnected ? '推送对话至云端' : '复制会话与工作区快照'}
                    </span>
                    <span className="block text-[10px] text-zinc-400">
                      {isCloudConnected ? '同步当前上下文和文件到云端接续' : '云端未连接，创建本地独立副本'}
                    </span>
                  </span>
                </button>
              )}

              {onOpenCloudSettings && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setDeviceMenuOpen(false);
                    onOpenCloudSettings();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-2 rounded-xl text-left text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/80 dark:hover:bg-zinc-800/70 transition"
                >
                  <Radio className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  <span className="min-w-0">
                    <span className="block font-medium">远程控制与云端配置</span>
                    <span className="block text-[10px] text-zinc-400">
                      {cloudLink?.state === 'connected' ? '云端隧道已连接' : '配置云端地址或配对远端设备'}
                    </span>
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        <ExtensionOutlet region="topbar-actions" position="after" className="inline-flex items-center gap-1" />
      </div>

      {/* Shared Sliding Centered Hover Tooltip below TopBar icons */}
      {hoverTip && (
        <div
          role="tooltip"
          aria-hidden={!tipVisible}
          style={{
            left: 0,
            top: hoverTip.top,
            transform: `translate3d(${hoverTip.centerX}px, 0, 0) translateX(-50%)`,
          }}
          className={`absolute z-50 pointer-events-none whitespace-nowrap rounded-lg px-2 py-1 text-[11px] font-medium bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-lg transition-[transform,opacity] duration-150 ease-out ${
            tipVisible ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {hoverTip.label}
        </div>
      )}
    </header>
  );
}
