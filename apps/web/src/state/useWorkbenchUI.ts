import { useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorBannerState } from '../components/ErrorBanner';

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
  const rightStateRef = useRef<{ open: boolean; tab: RightDrawerTab }>({ open: false, tab: 'changes' });
  rightStateRef.current = { open: rightOpen, tab: rightTab };
  const [fileToOpen, setFileToOpen] = useState<string | null>(null);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const [errorBanner, setErrorBanner] = useState<ErrorBannerState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorSeqRef = useRef(0);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('o_agent_theme', dark ? 'dark' : 'light');
  }, [dark]);

  const dismissErrorBanner = useCallback(() => {
    setErrorBanner(null);
  }, []);

  const showToast = useCallback((msg: string, err = false) => {
    if (err) {
      setErrorBanner({ id: ++errorSeqRef.current, message: msg, timestamp: Date.now() });
      return;
    }
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg, err: false });
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 3800);
  }, []);

  const openDrawerTab = useCallback((tab: RightDrawerTab) => {
    setPage('chat');
    const current = rightStateRef.current;
    const nextOpen = current.open && current.tab === tab ? false : true;
    rightStateRef.current = { open: nextOpen, tab };
    setRightTab(tab);
    setRightOpen(nextOpen);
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
    toast,
    showToast,
    errorBanner,
    dismissErrorBanner,
  };
}
