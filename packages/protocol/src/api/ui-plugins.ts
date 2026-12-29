/**
 * Browser-safe Dynamic UI Plugin Host contracts (Phase 2 — Track 8).
 * Zero `node:*` imports allowed.
 */

export type PluginUiPanelSlot =
  | 'sidebar_nav'
  | 'right_drawer_tab'
  | 'settings_tab'
  | 'message_card_renderer'
  | 'topbar_widget';

export type PluginUiRenderMode = 'sandbox_html' | 'declarative';

export type PluginUiPermission =
  | 'read_session_meta'
  | 'invoke_own_tools'
  | 'read_own_kv'
  | 'write_own_kv'
  | 'notify_toast'
  | 'open_workspace_file'
  | 'request_chat_prompt';

export interface DeclarativeWidgetAction {
  id: string;
  label: string;
  toolName: string;
  defaultArgs?: Record<string, unknown>;
  variant?: 'primary' | 'secondary' | 'danger';
  confirmMessage?: string;
}

export type DeclarativeWidgetBlock =
  | {
      kind: 'stats';
      items: Array<{ label: string; value: string; tone?: 'neutral' | 'success' | 'warning' | 'danger' }>;
    }
  | {
      kind: 'markdown';
      content: string;
    }
  | {
      kind: 'kv_list';
      items: Array<{ key: string; value: string }>;
    }
  | {
      kind: 'table';
      columns: string[];
      rows: string[][];
    }
  | {
      kind: 'actions';
      actions: DeclarativeWidgetAction[];
    };

export interface DeclarativeWidgetSchema {
  title: string;
  description?: string;
  refreshTool?: string;
  blocks: DeclarativeWidgetBlock[];
}

export interface PluginUiPanelSpec {
  id: string;
  title: string;
  icon?: string;
  slot: PluginUiPanelSlot;
  renderMode?: PluginUiRenderMode;
  /** Relative path to entry HTML file inside plugin directory (required for sandbox_html). */
  entry?: string;
  /** Native React widget schema (optional for declarative mode). */
  declarativeSchema?: DeclarativeWidgetSchema;
  permissions: PluginUiPermission[];
  /** Optional tool names that trigger this panel when slot === 'message_card_renderer'. */
  matchToolNames?: string[];
  defaultHeight?: number;
}

export interface MountedUiPanelView {
  pluginId: string;
  pluginName: string;
  version: string;
  panelId: string;
  title: string;
  icon?: string;
  slot: PluginUiPanelSlot;
  renderMode: PluginUiRenderMode;
  permissions: PluginUiPermission[];
  matchToolNames?: string[];
  declarativeSchema?: DeclarativeWidgetSchema;
  defaultHeight?: number;
  quarantined?: boolean;
  quarantineReason?: string;
}

export interface UiPanelTicketResponse {
  ticket: string;
  entryUrl: string;
  expiresAt: string;
  nonce: string;
}

export interface UiBridgeHostContext {
  pluginId: string;
  panelId: string;
  version: string;
  theme: 'light' | 'dark';
  sessionId?: string | null;
  sessionTitle?: string | null;
  workspaceName?: string | null;
  permissions: PluginUiPermission[];
}

export interface UiBridgeRpcRequest {
  protocol: 'o-agent-ui-bridge/v1';
  id: string;
  method:
    | 'host.getContext'
    | 'host.resize'
    | 'host.toast'
    | 'host.openWorkspaceFile'
    | 'host.requestChatPrompt'
    | 'plugin.invokeTool'
    | 'plugin.kv.get'
    | 'plugin.kv.set'
    | 'plugin.kv.delete';
  params?: Record<string, unknown>;
}

export interface UiBridgeRpcResponse {
  protocol: 'o-agent-ui-bridge/v1';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}
