import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../api';
import { extensionRuntime } from '../extensions/runtime';

export interface AppearanceSettings {
  wallpaperEnabled: boolean;
  wallpaperPath: string;
  wallpaperLibraryDir: string;
  wallpaperFit: 'cover' | 'contain';
  surfaceOpacity: number;
  wallpaperBlur: number;
  wallpaperDim: number;
  wallpaperMuted: boolean;
  autoContrast: boolean;
}

export interface AppearanceStateResponse {
  settings: AppearanceSettings;
  mediaKind: 'image' | 'video' | 'none';
  mediaUrl: string | null;
  fileExists: boolean;
  themesDir: string;
  customCssFiles: Array<{ name: string; bytes: number }>;
}

export interface AppearanceLibraryItem {
  projectTitle?: string;
  projectType?: 'scene' | 'video' | 'web';
  name: string;
  path: string;
  mediaKind: 'image' | 'video';
  size: number;
  source: 'library' | 'uploaded';
  previewUrl: string;
}

const DEFAULT_APPEARANCE: AppearanceStateResponse = {
  settings: {
    wallpaperEnabled: false,
    wallpaperPath: '',
    wallpaperLibraryDir: '',
    wallpaperFit: 'cover',
    surfaceOpacity: 0.88,
    wallpaperBlur: 0,
    wallpaperDim: 0.12,
    wallpaperMuted: true,
    autoContrast: true,
  },
  mediaKind: 'none',
  mediaUrl: null,
  fileExists: false,
  themesDir: '',
  customCssFiles: [],
};

const USER_CSS_STYLE_ID = 'oa-user-themes-css';

function applyCustomCss(css: string) {
  let el = document.getElementById(USER_CSS_STYLE_ID) as HTMLStyleElement | null;
  if (!css.trim()) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = USER_CSS_STYLE_ID;
    document.head.appendChild(el);
  }
  el.textContent = css;
}

export function useAppearance(enabled: boolean) {
  const [state, setState] = useState<AppearanceStateResponse>(DEFAULT_APPEARANCE);
  const [saving, setSaving] = useState(false);

  const refreshAppearance = useCallback(async () => {
    if (extensionRuntime.isSafeMode) {
      applyCustomCss('');
      return;
    }
    try {
      const [appearRes, cssRes] = await Promise.all([
        apiFetch<AppearanceStateResponse>('/api/v2/settings/appearance'),
        apiFetch<{ css: string }>('/api/v2/appearance/custom-css').catch(() => ({ css: '' })),
      ]);
      setState(appearRes);
      applyCustomCss(cssRes.css ?? '');
    } catch {
      // Keep default clean appearance if server does not expose appearance yet
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refreshAppearance();
  }, [enabled, refreshAppearance]);

  const wallpaperActive = Boolean(
    !extensionRuntime.isSafeMode &&
      state.settings.wallpaperEnabled &&
      state.mediaUrl &&
      state.mediaKind !== 'none',
  );

  // Sync root surface translucency tokens cleanly onto <html>
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('oa-has-wallpaper', wallpaperActive);
    if (wallpaperActive) {
      const alpha = Math.min(1, Math.max(0.35, state.settings.surfaceOpacity));
      const sidebarAlpha = Math.min(1, Math.max(0.42, alpha + 0.04));
      root.style.setProperty('--oa-surface-alpha', String(alpha));
      root.style.setProperty('--oa-sidebar-alpha', String(sidebarAlpha));
    } else {
      root.style.removeProperty('--oa-surface-alpha');
      root.style.removeProperty('--oa-sidebar-alpha');
    }
    return () => {
      root.classList.remove('oa-has-wallpaper');
      root.style.removeProperty('--oa-surface-alpha');
      root.style.removeProperty('--oa-sidebar-alpha');
    };
  }, [wallpaperActive, state.settings.surfaceOpacity]);

  const updateAppearance = useCallback(async (patch: Partial<AppearanceSettings>) => {
    setSaving(true);
    try {
      const res = await apiFetch<AppearanceStateResponse>('/api/v2/settings/appearance', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      setState(res);
      return res;
    } finally {
      setSaving(false);
    }
  }, []);

  const uploadWallpaperFile = useCallback(async (file: File) => {
    const form = new FormData();
    form.append('file', file);
    const res = await apiFetch<{
      ok: boolean;
      name: string;
      path: string;
      mediaKind: 'image' | 'video';
      size: number;
      mediaUrl: string | null;
    }>('/api/v2/settings/appearance/upload', {
      method: 'POST',
      body: form,
    });
    return res;
  }, []);

  const loadLibrary = useCallback(async () => {
    return apiFetch<{
      items: AppearanceLibraryItem[];
      libraryDir: string;
      uploadedDir: string;
    }>('/api/v2/settings/appearance/library');
  }, []);

  return {
    appearance: state,
    wallpaperActive,
    saving,
    refreshAppearance,
    updateAppearance,
    uploadWallpaperFile,
    loadLibrary,
  };
}
