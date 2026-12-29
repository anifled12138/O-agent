import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, Shield } from 'lucide-react';
import type {
  MountedUiPanelView,
  PluginUiPermission,
  UiBridgeHostContext,
  UiBridgeRpcRequest,
  UiBridgeRpcResponse,
} from '@harness/api-contracts';
import { uiPluginsApi } from '../../services/platformApi';
import { PREVIEW_SANDBOX_PLUGIN_HTML } from '../../services/platformMock';

const HANDSHAKE_TIMEOUT_MS = 6000;

export function SandboxIframeHost({
  panel,
  dark,
  sessionId,
  sessionTitle,
  workspaceName,
  inlineAutoHeight = false,
  onToast,
  onOpenWorkspaceFile,
  onRequestChatPrompt,
  onReportCrash,
}: {
  panel: MountedUiPanelView;
  dark: boolean;
  sessionId?: string | null;
  sessionTitle?: string | null;
  workspaceName?: string | null;
  inlineAutoHeight?: boolean;
  onToast: (msg: string, err?: boolean) => void;
  onOpenWorkspaceFile?: (relPath: string) => void;
  onRequestChatPrompt?: (prompt: string) => void;
  onReportCrash: (reason: string) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const [ticketUrl, setTicketUrl] = useState<string | null>(null);
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [nonce, setNonce] = useState('');
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [frameHeight, setFrameHeight] = useState<number>(panel.defaultHeight ?? 420);
  const [reloadSeq, setReloadSeq] = useState(0);

  // Keep latest callbacks/context in refs so the MessagePort handler never goes stale
  const ctxRef = useRef({
    dark,
    sessionId,
    sessionTitle,
    workspaceName,
    onToast,
    onOpenWorkspaceFile,
    onRequestChatPrompt,
    onReportCrash,
  });
  ctxRef.current = {
    dark,
    sessionId,
    sessionTitle,
    workspaceName,
    onToast,
    onOpenWorkspaceFile,
    onRequestChatPrompt,
    onReportCrash,
  };

  // Mint ephemeral read-only ticket (never exposes HARNESS_AUTH_TOKEN to untrusted iframe)
  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setErrorMsg(null);
    setTicketUrl(null);
    setSrcDoc(null);

    void uiPluginsApi
      .mintTicket(panel.pluginId, panel.panelId)
      .then((res) => {
        if (cancelled) return;
        setNonce(res.nonce);
        if (res.entryUrl === 'about:srcdoc') {
          setSrcDoc(PREVIEW_SANDBOX_PLUGIN_HTML);
        } else {
          setTicketUrl(res.entryUrl);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : '无法签发沙箱加载票据';
        setStatus('error');
        setErrorMsg(msg);
        ctxRef.current.onReportCrash(msg);
      });

    return () => {
      cancelled = true;
    };
  }, [panel.pluginId, panel.panelId, panel.version, reloadSeq]);

  // Push live theme changes to connected iframe
  useEffect(() => {
    portRef.current?.postMessage({
      protocol: 'o-agent-ui-bridge/v1',
      type: 'host:theme',
      theme: dark ? 'dark' : 'light',
    });
  }, [dark]);

  // Handshake timeout circuit breaker
  useEffect(() => {
    if (status !== 'loading' || (!ticketUrl && !srcDoc)) return;
    const timer = setTimeout(() => {
      const msg = '插件沙箱握手超时（超过 6 秒未响应 bridge:ready）';
      setStatus('error');
      setErrorMsg(msg);
      ctxRef.current.onReportCrash(msg);
    }, HANDSHAKE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [status, ticketUrl, srcDoc]);

  // Cleanup MessagePort on unmount
  useEffect(() => {
    return () => {
      portRef.current?.close();
      portRef.current = null;
    };
  }, []);

  function hasPermission(perm: PluginUiPermission): boolean {
    return panel.permissions.includes(perm);
  }

  async function handleRpc(req: UiBridgeRpcRequest): Promise<unknown> {
    const latest = ctxRef.current;
    switch (req.method) {
      case 'host.getContext': {
        const ctx: UiBridgeHostContext = {
          pluginId: panel.pluginId,
          panelId: panel.panelId,
          version: panel.version,
          theme: latest.dark ? 'dark' : 'light',
          sessionId: hasPermission('read_session_meta') ? (latest.sessionId ?? null) : null,
          sessionTitle: hasPermission('read_session_meta') ? (latest.sessionTitle ?? null) : null,
          workspaceName: hasPermission('read_session_meta') ? (latest.workspaceName ?? null) : null,
          permissions: [...panel.permissions],
        };
        return ctx;
      }

      case 'host.resize': {
        const rawH = Number(req.params?.height);
        if (Number.isFinite(rawH) && rawH >= 80) {
          setFrameHeight(Math.min(Math.max(Math.ceil(rawH), 120), 1200));
        }
        return { ok: true };
      }

      case 'host.toast': {
        if (!hasPermission('notify_toast')) throw new Error('Permission denied: notify_toast');
        const message = String(req.params?.message ?? '').trim().slice(0, 200);
        if (message) latest.onToast(message, Boolean(req.params?.err));
        return { ok: true };
      }

      case 'host.openWorkspaceFile': {
        if (!hasPermission('open_workspace_file')) throw new Error('Permission denied: open_workspace_file');
        const relPath = String(req.params?.relPath ?? '').trim();
        if (!relPath || relPath.includes('..')) throw new Error('Invalid relative path');
        latest.onOpenWorkspaceFile?.(relPath);
        return { ok: true };
      }

      case 'host.requestChatPrompt': {
        if (!hasPermission('request_chat_prompt')) throw new Error('Permission denied: request_chat_prompt');
        const prompt = String(req.params?.prompt ?? '').trim().slice(0, 4000);
        if (!prompt) throw new Error('Empty prompt');
        latest.onRequestChatPrompt?.(prompt);
        return { ok: true };
      }

      case 'plugin.invokeTool': {
        if (!hasPermission('invoke_own_tools')) throw new Error('Permission denied: invoke_own_tools');
        const toolName = String(req.params?.toolName ?? '').trim();
        if (!toolName) throw new Error('Missing toolName');
        const args =
          req.params?.args && typeof req.params.args === 'object' && !Array.isArray(req.params.args)
            ? (req.params.args as Record<string, unknown>)
            : {};
        return uiPluginsApi.invokeTool(panel.pluginId, toolName, args, latest.sessionId, panel.panelId);
      }

      case 'plugin.kv.get': {
        if (!hasPermission('read_own_kv')) throw new Error('Permission denied: read_own_kv');
        const key = String(req.params?.key ?? '').trim();
        if (!key) throw new Error('Missing key');
        return uiPluginsApi.kvGet(panel.pluginId, key, panel.panelId);
      }

      case 'plugin.kv.set': {
        if (!hasPermission('write_own_kv')) throw new Error('Permission denied: write_own_kv');
        const key = String(req.params?.key ?? '').trim();
        if (!key) throw new Error('Missing key');
        return uiPluginsApi.kvSet(panel.pluginId, key, req.params?.value, panel.panelId);
      }

      case 'plugin.kv.delete': {
        if (!hasPermission('write_own_kv')) throw new Error('Permission denied: write_own_kv');
        const key = String(req.params?.key ?? '').trim();
        if (!key) throw new Error('Missing key');
        return { ok: await uiPluginsApi.kvDelete(panel.pluginId, key, panel.panelId) };
      }

      default:
        throw new Error(`Unsupported RPC method: ${String((req as { method?: unknown }).method)}`);
    }
  }

  function handleIframeLoad() {
    const win = iframeRef.current?.contentWindow;
    if (!win || !nonce) return;

    portRef.current?.close();
    const channel = new MessageChannel();
    portRef.current = channel.port1;

    channel.port1.onmessage = (ev: MessageEvent) => {
      const data = ev.data as
        | { protocol?: string; type?: string; nonce?: string }
        | UiBridgeRpcRequest
        | null;
      if (!data || data.protocol !== 'o-agent-ui-bridge/v1') return;

      if ('type' in data && data.type === 'bridge:ready') {
        if (data.nonce !== nonce) return;
        setStatus('ready');
        channel.port1.postMessage({
          protocol: 'o-agent-ui-bridge/v1',
          type: 'host:theme',
          theme: ctxRef.current.dark ? 'dark' : 'light',
        });
        return;
      }

      const req = data as UiBridgeRpcRequest;
      if (typeof req.id === 'string' && typeof req.method === 'string') {
        void handleRpc(req)
          .then((result) => {
            const resp: UiBridgeRpcResponse = {
              protocol: 'o-agent-ui-bridge/v1',
              id: req.id,
              ok: true,
              result,
            };
            channel.port1.postMessage(resp);
          })
          .catch((err) => {
            const resp: UiBridgeRpcResponse = {
              protocol: 'o-agent-ui-bridge/v1',
              id: req.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            };
            channel.port1.postMessage(resp);
          });
      }
    };

    // Transfer port2 to opaque-origin sandboxed iframe
    win.postMessage(
      {
        protocol: 'o-agent-ui-bridge/v1',
        type: 'bridge:init',
        nonce,
      },
      '*',
      [channel.port2],
    );
  }

  if (status === 'error') {
    return (
      <div className="p-5 text-center space-y-3">
        <AlertTriangle className="w-7 h-7 text-amber-500 mx-auto" />
        <div className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">
          沙箱面板「{panel.title}」加载异常
        </div>
        <p className="text-[11px] text-zinc-500 max-w-sm mx-auto leading-relaxed">{errorMsg}</p>
        <button
          type="button"
          onClick={() => setReloadSeq((n) => n + 1)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          重新加载沙箱
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex-1 flex flex-col min-h-0 w-full">
      <div className="px-3 py-1.5 border-b border-zinc-200/70 dark:border-zinc-800/80 bg-zinc-50/70 dark:bg-zinc-900/50 flex items-center justify-between gap-2 text-[11px] shrink-0">
        <span className="inline-flex items-center gap-1.5 text-zinc-500 min-w-0 truncate">
          <Shield className="w-3 h-3 text-emerald-500 shrink-0" />
          <span className="truncate font-mono">
            {panel.pluginId} v{panel.version}
          </span>
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 shrink-0">
            零信任沙箱
          </span>
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          {status === 'loading' && (
            <span className="inline-flex items-center gap-1 text-indigo-500">
              <Loader2 className="w-3 h-3 animate-spin" />
              握手中
            </span>
          )}
          <button
            type="button"
            onClick={() => setReloadSeq((n) => n + 1)}
            className="p-1 rounded text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
            title="刷新插件沙箱"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        </div>
      </div>

      {(ticketUrl || srcDoc) && (
        <iframe
          ref={iframeRef}
          title={`${panel.pluginName} - ${panel.title}`}
          sandbox="allow-scripts"
          src={ticketUrl ?? undefined}
          srcDoc={srcDoc ?? undefined}
          onLoad={handleIframeLoad}
          style={inlineAutoHeight ? { height: `${frameHeight}px` } : undefined}
          className={`w-full border-0 bg-transparent ${inlineAutoHeight ? '' : 'flex-1 min-h-[360px]'}`}
        />
      )}
    </div>
  );
}
