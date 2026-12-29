import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MountedUiPanelView, PluginUiPanelSlot } from '@harness/api-contracts';
import { uiPluginsApi, type DataSourceKind } from '../services/platformApi';

const MAX_CRASHES_BEFORE_QUARANTINE = 3;

export function panelKey(pluginId: string, panelId: string): string {
  return `${pluginId}::${panelId}`;
}

export function useMountedUiPanels(contractMock: boolean) {
  const [panels, setPanels] = useState<MountedUiPanelView[]>([]);
  const [source, setSource] = useState<DataSourceKind>('unavailable');
  const [epoch, setEpoch] = useState(0);
  const [crashCounts, setCrashCounts] = useState<Record<string, { count: number; lastError: string }>>({});

  const refreshPanels = useCallback(async () => {
    const res = await uiPluginsApi.listPanels();
    setSource(res.source);
    setEpoch(res.data.epoch);
    setPanels(res.data.panels);
  }, [contractMock]);

  useEffect(() => {
    void refreshPanels();
  }, [refreshPanels]);

  // Live SSE hot-mount / hot-unmount whenever backend plugins load, toggle, upgrade, or rollback
  useEffect(() => {
    return uiPluginsApi.subscribePanelEvents((ev) => {
      setEpoch(ev.epoch);
      if (Array.isArray(ev.panels)) {
        setPanels(ev.panels);
        setSource('live');
      } else {
        void refreshPanels();
      }
    });
  }, [contractMock, refreshPanels]);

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
    source,
    epoch,
    refreshPanels,
    bySlot,
    matchToolCards,
    reportPanelCrash,
    resetPanelQuarantine,
  };
}
