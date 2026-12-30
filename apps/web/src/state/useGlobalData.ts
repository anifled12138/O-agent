import { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiFetch,
  getAuthToken,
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
import { domainFailure, getDomain, onAuthExpired, type DomainState } from '../services/httpClient';

export function useGlobalData(onInitialLoaded?: (hasProviders: boolean) => void) {
  const [failure, setFailure] = useState<DomainState>();
  const [initialLoaded, setInitialLoaded] = useState(false);
  const initialLoadedRef = useRef(false);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [authLocked, setAuthLocked] = useState(false);
  const [nodes, setNodes] = useState<RuntimeNodeInfo[]>([]);
  const [cloudLink, setCloudLink] = useState<CloudLinkStatus | null>(null);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [modelOrder, setModelOrder] = useState<string[]>([]);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [plugins, setPlugins] = useState<SubstratePluginInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerStatusView[]>([]);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [notes, setNotes] = useState<ExperienceNote[]>([]);

  useEffect(() => onAuthExpired(() => setAuthLocked(true)), []);

  const refreshGlobal = useCallback(async () => {
    try {
      const token = getAuthToken();
      const h = await apiFetch<HealthInfo>('/api/v2/health');
      if (getAuthToken() !== token) return;
      setHealth(h);
      if (h.authRequired && !getAuthToken()) {
        setAuthLocked(true);
        setInitialLoaded(true);
        return;
      }

      const [n, cl, p, s, pl, mcps, t, no] = await Promise.all([
        apiFetch<{ nodes: RuntimeNodeInfo[] }>('/api/v2/nodes'),
        getDomain<{ status: CloudLinkStatus }>('/api/v2/cloud-link'),
        apiFetch<{ providers: ProviderItem[]; modelOrder?: string[] }>('/api/v2/providers'),
        apiFetch<{ sessions: ChatSession[] }>('/api/v2/sessions'),
        getDomain<{ plugins: SubstratePluginInfo[] }>('/api/v2/plugins'),
        getDomain<{ servers: McpServerStatusView[] }>('/api/v2/mcp/servers'),
        apiFetch<{ tools: ToolItem[] }>('/api/v2/tools'),
        apiFetch<{ notes: ExperienceNote[] }>('/api/v2/notes'),
      ]);
      if (getAuthToken() !== token) return;
      setFailure([cl, pl, mcps].find(result => result.source !== 'live'));
      setAuthLocked(false);
      setNodes(n.nodes);
      setCloudLink(cl.data?.status ?? null);
      setProviders(p.providers);
      setModelOrder(p.modelOrder ?? []);
      setSessions(s.sessions);
      setSessionsLoaded(true);
      setPlugins(pl.data?.plugins ?? []);
      setMcpServers(mcps.data?.servers ?? []);
      setTools(t.tools);
      setNotes(no.notes);
      if (!initialLoadedRef.current) {
        initialLoadedRef.current = true;
        onInitialLoaded?.(p.providers.length > 0);
      }
    } catch (err) {
      setFailure(domainFailure(err));
    } finally {
      setInitialLoaded(true);
    }
  }, [onInitialLoaded]);

  useEffect(() => {
    void refreshGlobal();
  }, [refreshGlobal]);

  return {
    initialLoaded,
    failure,
    health,
    authLocked,
    setAuthLocked,
    nodes,
    cloudLink,
    providers,
    modelOrder,
    setModelOrder,
    sessions,
    sessionsLoaded,
    setSessions,
    plugins,
    mcpServers,
    tools,
    notes,
    refreshGlobal,
  };
}
