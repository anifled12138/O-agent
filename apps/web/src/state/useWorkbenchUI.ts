import { useCallback, useEffect, useRef, useState } from 'react';
import { isContractMockEnabled, setContractMockEnabled } from '../services/contractMock';

export type PageKey = 'chat' | 'tools' | 'notes' | 'settings' | 'plugin';
export type BuiltinDrawerTab = 'changes' | 'browser' | 'tasks' | 'insights';
export type RightDrawerTab = BuiltinDrawerTab | `plugin:${string}:${string}`;

const ONBOARDING_SEEN_KEY = 'o_agent_onboarding_seen_v2';

export function useWorkbenchUI() {
  const [dark, setDark] = useState<boolean>(() => localStorage.getItem('o_agent_theme') === 'dark');
  const [page, setPage] = useState<PageKey>('chat');
  const [activePluginPage, setActivePluginPage] = useState<{ pluginId: string; panelId: string } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 900 : true,
  );
  const [rightOpen, setRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<RightDrawerTab>('changes');
  const [fileToOpen, setFileToOpen] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [contractMock, setContractMockState] = useState<boolean>(() => isContractMockEnabled());
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('o_agent_theme', dark ? 'dark' : 'light');
  }, [dark]);

  const showToast = useCallback((msg: string, err = false) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg, err });
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3800);
  }, []);

  const openDrawerTab = useCallback((tab: RightDrawerTab) => {
    setPage('chat');
    setRightTab((prevTab) => {
      setRightOpen((prevOpen) => (prevOpen && prevTab === tab ? false : true));
      return tab;
    });
  }, []);

  const forceOpenDrawerTab = useCallback((tab: RightDrawerTab) => {
    setPage('chat');
    setRightTab(tab);
    setRightOpen(true);
  }, []);

  const openWorkspaceFile = useCallback((relPath: string) => {
    setPage('chat');
    setRightTab('changes');
    setFileToOpen(relPath);
    setRightOpen(true);
  }, []);

  const openPluginPage = useCallback((pluginId: string, panelId: string) => {
    setActivePluginPage({ pluginId, panelId });
    setPage('plugin');
  }, []);

  const toggleContractMock = useCallback(
    (explicit?: boolean) => {
      const next = explicit !== undefined ? explicit : !contractMock;
      setContractMockEnabled(next);
      setContractMockState(next);
      showToast(
        next
          ? '已开启契约预览模式（动态 UI 插件宿主、版本治理、飞书/TG/企业微信通知与监控将展示示例契约数据）'
          : '已关闭契约预览模式，恢复仅显示后端实时数据',
      );
    },
    [contractMock, showToast],
  );

  const dismissOnboarding = useCallback(() => {
    localStorage.setItem(ONBOARDING_SEEN_KEY, '1');
    setOnboardingOpen(false);
  }, []);

  const maybePromptOnboarding = useCallback((hasProviders: boolean) => {
    if (!hasProviders && localStorage.getItem(ONBOARDING_SEEN_KEY) !== '1') {
      setOnboardingOpen(true);
    }
  }, []);

  // Global keyboard shortcuts: Ctrl/Cmd+K (Command Palette), Ctrl/Cmd+B (Sidebar), Escape (Overlays)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (e.key === 'Escape') {
        if (commandPaletteOpen) setCommandPaletteOpen(false);
        else if (onboardingOpen) dismissOnboarding();
        else if (timelineOpen) setTimelineOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandPaletteOpen, onboardingOpen, timelineOpen, dismissOnboarding]);

  return {
    dark,
    setDark,
    page,
    setPage,
    activePluginPage,
    openPluginPage,
    sidebarOpen,
    setSidebarOpen,
    rightOpen,
    setRightOpen,
    rightTab,
    setRightTab,
    openDrawerTab,
    forceOpenDrawerTab,
    fileToOpen,
    setFileToOpen,
    openWorkspaceFile,
    timelineOpen,
    setTimelineOpen,
    commandPaletteOpen,
    setCommandPaletteOpen,
    onboardingOpen,
    setOnboardingOpen,
    dismissOnboarding,
    maybePromptOnboarding,
    contractMock,
    toggleContractMock,
    toast,
    showToast,
  };
}
