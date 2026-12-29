import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MountedUiPanelView, PluginUiPanelSlot } from '@harness/api-contracts';
import { ApiError, domainFailure, type DomainState } from '../services/httpClient';
import { uiPluginsApi } from '../services/platformApi';

const MAX_CRASHES_BEFORE_QUARANTINE = 3;

export function panelKey(pluginId: string, panelId: string): string {
  return `${pluginId}::${panelId}`;
}

export function useMountedUiPanels(enabled: boolean) {
  const [panels, setPanels] = useState<MountedUiPanelView[]>([]);
  const [failure, setFailure] = useState<DomainState>();
  const [streamFailure, setStreamFailure] = useState<DomainState>();
  const [attempt, setAttempt] = useState(0);
  const revision = useRef(0);
  const [epoch, setEpoch] = useState(0);
  const [crashCounts, setCrashCounts] = useState<Record<string, { count: number; lastError: string }>>({});

  const refreshPanels = useCallback(async () => {
    const request = ++revision.current;
    const res = await uiPluginsApi.listPanels();
    if (request !== revision.current) return;
    setFailure(res.source === 'live' ? undefined : res);
    setEpoch(res.data.epoch);
    setPanels(res.data.panels);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setStreamFailure(undefined);
    void refreshPanels();
    async function listen() {
      try {
        await uiPluginsApi.subscribePanelEvents((ev) => {
          if (ctrl.signal.aborted) return;
          if (!ev.panels) {
            void refreshPanels();
            return;
          }
          ++revision.current;
          setFailure(undefined);
          setEpoch(ev.epoch);
          setPanels(ev.panels);
        }, ctrl.signal);
        throw new Error('连接已中断');
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setStreamFailure(domainFailure(err));
        if (err instanceof ApiError && [401, 403, 404].includes(err.status)) return;
        timer = setTimeout(() => setAttempt(n => n + 1), 5000);
      }
    }
    void listen();
    return () => {
      ++revision.current;
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [enabled, attempt, refreshPanels]);

  const reportPanelCrash = useCallback((pluginId: string, panelId: string, reason: string) => {
    const key = panelKey(pluginId, panelId);
    setCrashCounts((prev) => {
      const cur = prev[key]?.count ?? 0;
      return {
        ...prev,
        [key]: { count: cur + 1, lastError: reason },
      };
    });
  }, []);

  const resetPanelQuarantine = useCallback((pluginId: string, panelId: string) => {
    const key = panelKey(pluginId, panelId);
    setCrashCounts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const effectivePanels = useMemo(
    () =>
      panels.map((p) => {
        const crash = crashCounts[panelKey(p.pluginId, p.panelId)];
        if (crash && crash.count >= MAX_CRASHES_BEFORE_QUARANTINE) {
          return {
            ...p,
            quarantined: true,
            quarantineReason: crash.lastError,
          };
        }
        return p;
      }),
    [panels, crashCounts],
  );

  const bySlot = useCallback(
    (slot: PluginUiPanelSlot) => effectivePanels.filter((p) => p.slot === slot),
    [effectivePanels],
  );

  const matchToolCards = useCallback(
    (toolName: string) =>
      effectivePanels.filter(
        (p) =>
          p.slot === 'message_card_renderer' &&
          Array.isArray(p.matchToolNames) &&
          p.matchToolNames.includes(toolName),
      ),
    [effectivePanels],
  );

  return {
    panels: effectivePanels,
    failure: failure ?? streamFailure,
    retry: () => setAttempt(n => n + 1),
    epoch,
    refreshPanels,
    bySlot,
    matchToolCards,
    reportPanelCrash,
    resetPanelQuarantine,
  };
}
