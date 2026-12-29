import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertOctagon, RotateCcw, ShieldAlert } from 'lucide-react';
import type { MountedUiPanelView } from '@harness/api-contracts';
import { DeclarativeWidgetRenderer } from './DeclarativeWidgetRenderer';
import { SandboxIframeHost } from './SandboxIframeHost';
import { resolvePluginIcon } from './pluginIconMap';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class PluginErrorBoundary extends Component<
  {
    pluginTitle: string;
    onCrash: (reason: string) => void;
    children: ReactNode;
  },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, errorMessage: error.message || '组件渲染异常' };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onCrash(error.message || 'React 渲染异常');
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="p-5 text-center space-y-2.5">
          <AlertOctagon className="w-7 h-7 text-rose-500 mx-auto" />
          <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
            插件面板「{this.props.pluginTitle}」渲染崩溃（已被错误边界拦截）
          </div>
          <p className="text-[11px] font-mono text-zinc-500">{this.state.errorMessage}</p>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false, errorMessage: '' })}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            尝试恢复
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export interface PluginSlotHostProps {
  panel: MountedUiPanelView;
  dark: boolean;
  sessionId?: string | null;
  sessionTitle?: string | null;
  workspaceName?: string | null;
  inlineAutoHeight?: boolean;
  toolPayload?: unknown;
  onToast: (msg: string, err?: boolean) => void;
  onOpenWorkspaceFile?: (relPath: string) => void;
  onRequestChatPrompt?: (prompt: string) => void;
  onReportCrash: (pluginId: string, panelId: string, reason: string) => void;
  onResetQuarantine: (pluginId: string, panelId: string) => void;
}

/**
 * Unified Dual-Mode Dynamic UI Plugin Host (Track 8).
 * Wraps every mounted panel with ErrorBoundary + 3-strike quarantine circuit breaker,
 * routing cleanly between native Declarative widgets and zero-trust `sandbox="allow-scripts"` iframes.
 */
export function PluginSlotHost({
  panel,
  dark,
  sessionId,
  sessionTitle,
  workspaceName,
  inlineAutoHeight = false,
  toolPayload,
  onToast,
  onOpenWorkspaceFile,
  onRequestChatPrompt,
  onReportCrash,
  onResetQuarantine,
}: PluginSlotHostProps) {
  if (panel.quarantined) {
    return (
      <div className="p-6 text-center space-y-3">
        <ShieldAlert className="w-8 h-8 text-rose-500 mx-auto" />
        <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          插件面板「{panel.title}」连续异常，已自动隔离熔断
        </div>
        <p className="text-xs text-zinc-500 max-w-md mx-auto leading-relaxed">
          为保护主工作台稳定，宿主机已暂停渲染该扩展。最后一次报错：{panel.quarantineReason ?? '未知错误'}
        </p>
        <button
          type="button"
          onClick={() => onResetQuarantine(panel.pluginId, panel.panelId)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          解除隔离并重试
        </button>
      </div>
    );
  }

  return (
    <PluginErrorBoundary
      pluginTitle={panel.title}
      onCrash={(reason) => onReportCrash(panel.pluginId, panel.panelId, reason)}
    >
      {panel.renderMode === 'declarative' ? (
        <div className={inlineAutoHeight ? '' : 'flex-1 overflow-y-auto'}>
          <DeclarativeWidgetRenderer
            panel={panel}
            sessionId={sessionId}
            toolPayload={toolPayload}
            onToast={onToast}
          />
        </div>
      ) : (
        <SandboxIframeHost
          panel={panel}
          dark={dark}
          sessionId={sessionId}
          sessionTitle={sessionTitle}
          workspaceName={workspaceName}
          inlineAutoHeight={inlineAutoHeight}
          onToast={onToast}
          onOpenWorkspaceFile={onOpenWorkspaceFile}
          onRequestChatPrompt={onRequestChatPrompt}
          onReportCrash={(reason) => onReportCrash(panel.pluginId, panel.panelId, reason)}
        />
      )}
    </PluginErrorBoundary>
  );
}

/**
 * Compact 28px pills mounted in TopBar for plugins declaring `slot: 'topbar_widget'`.
 */
export function TopbarPluginWidgets({
  widgets,
  activeWidgetKey,
  onClickWidget,
}: {
  widgets: MountedUiPanelView[];
  activeWidgetKey?: string | null;
  onClickWidget: (panel: MountedUiPanelView) => void;
}) {
  if (widgets.length === 0) return null;
  return (
    <div className="flex items-center gap-1">
      {widgets.slice(0, 3).map((w) => {
        const Icon = resolvePluginIcon(w.icon);
        const key = `${w.pluginId}:${w.panelId}`;
        const active = activeWidgetKey === key;
        return (
          <button
            key={key}
            type="button"
            onClick={() => onClickWidget(w)}
            className={`h-7 inline-flex items-center gap-1 px-2 rounded-lg border text-[11px] font-medium transition ${
              active
                ? 'border-indigo-400 dark:border-indigo-500 bg-indigo-50/90 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-200'
                : 'border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/80 dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
            title={`${w.pluginName} (${w.pluginId} v${w.version})`}
          >
            <Icon className="w-3 h-3 text-indigo-500 shrink-0" />
            <span className="max-w-[110px] truncate">{w.title}</span>
          </button>
        );
      })}
    </div>
  );
}
