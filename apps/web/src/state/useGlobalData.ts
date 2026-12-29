import { useCallback, useEffect, useState } from 'react';
import {
  apiFetch,
  getAuthToken,
  setAuthToken,
  type ChatSession,
  type CloudLinkStatus,
  type ExperienceNote,
  type HealthInfo,
  type McpServerStatusView,
  type ProviderItem,
  type RuntimeNodeInfo,
  type SubstratePluginInfo,
  type ToolItem,
} from '../api';

export function useGlobalData(onInitialLoaded?: (hasProviders: boolean) => void) {
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [authLocked, setAuthLocked] = useState(false);
  const [nodes, setNodes] = useState<RuntimeNodeInfo[]>([]);
  const [cloudLink, setCloudLink] = useState<CloudLinkStatus | null>(null);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [modelOrder, setModelOrder] = useState<string[]>([]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [plugins, setPlugins] = useState<SubstratePluginInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerStatusView[]>([]);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [notes, setNotes] = useState<ExperienceNote[]>([]);

  const refreshGlobal = useCallback(async () => {
    try {
      const h = await apiFetch<HealthInfo>('/api/v2/health');
      setHealth(h);
      if (h.authRequired && !getAuthToken()) {
        setAuthLocked(true);
        setInitialLoaded(true);
        return;
      }

      const [n, cl, p, s, pl, mcps, t, no] = await Promise.all([
        apiFetch<{ nodes: RuntimeNodeInfo[] }>('/api/v2/nodes'),
        apiFetch<{ status: CloudLinkStatus }>('/api/v2/cloud-link').catch(() => ({ status: null })),
        apiFetch<{ providers: ProviderItem[]; modelOrder?: string[] }>('/api/v2/providers'),
        apiFetch<{ sessions: ChatSession[] }>('/api/v2/sessions'),
        apiFetch<{ plugins: SubstratePluginInfo[] }>('/api/v2/plugins').catch(() => ({ plugins: [] })),
        apiFetch<{ servers: McpServerStatusView[] }>('/api/v2/mcp/servers').catch(() => ({ servers: [] })),
        apiFetch<{ tools: ToolItem[] }>('/api/v2/tools'),
        apiFetch<{ notes: ExperienceNote[] }>('/api/v2/notes'),
      ]);
      setAuthLocked(false);
      setNodes(n.nodes);
      setCloudLink(cl.status);
      setProviders(p.providers);
      setModelOrder(p.modelOrder ?? []);
      setSessions(s.sessions);
      setPlugins(pl.plugins);
      setMcpServers(mcps.servers);
      setTools(t.tools);
      setNotes(no.notes);
      if (!initialLoaded) {
        onInitialLoaded?.(p.providers.length > 0);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('Unauthorized') || msg.includes('401')) {
        setAuthToken('');
        setAuthLocked(true);
      }
    } finally {
      setInitialLoaded(true);
    }
  }, [initialLoaded, onInitialLoaded]);

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  return {
    initialLoaded,
    health,
    authLocked,
    setAuthLocked,
    nodes,
    cloudLink,
    providers,
    modelOrder,
    setModelOrder,
    sessions,
    setSessions,
    plugins,
    mcpServers,
    tools,
    notes,
    refreshGlobal,
  };
}
