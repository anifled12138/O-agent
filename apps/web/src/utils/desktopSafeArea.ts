/**
 * Synchronizes frameless desktop title-bar / window-controls-overlay safe-area CSS variables
 * (`--oa-safe-top`, `--oa-safe-inline-end`) onto `document.documentElement`.
 *
 * Ensures modal headers, drawers, and floating close buttons never collide with native
 * Windows `titleBarOverlay` (`— □ ×`) or macOS traffic-light caption controls.
 */

interface WindowControlsOverlayLike {
  visible?: boolean;
  getTitlebarAreaRect?: () => DOMRect;
  addEventListener?: (type: 'geometrychange', listener: () => void) => void;
  removeEventListener?: (type: 'geometrychange', listener: () => void) => void;
}

const DEFAULT_WIN32_TITLEBAR_HEIGHT_PX = 48;
const DEFAULT_WIN32_CAPTION_WIDTH_PX = 140;
const DEFAULT_DARWIN_TITLEBAR_HEIGHT_PX = 38;

function computeSafeArea(): { top: number; inlineEnd: number } {
  if (typeof window === 'undefined') return { top: 0, inlineEnd: 0 };
  const isDesktop = Boolean(window.oDesktop?.isDesktop);
  const platform = window.oDesktop?.platform;
  const nav = navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike };
  const wco = nav.windowControlsOverlay;

  if (wco?.visible && typeof wco.getTitlebarAreaRect === 'function') {
    const rect = wco.getTitlebarAreaRect();
    const top = Math.max(0, Math.round(rect.height || 0));
    const rightGap = Math.max(0, Math.round(window.innerWidth - (rect.x + rect.width)));
    if (top > 0) {
      return {
        top,
        inlineEnd: rightGap > 0 ? rightGap : platform === 'win32' ? DEFAULT_WIN32_CAPTION_WIDTH_PX : 0,
      };
    }
  }

  if (isDesktop && platform === 'win32') {
    return { top: DEFAULT_WIN32_TITLEBAR_HEIGHT_PX, inlineEnd: DEFAULT_WIN32_CAPTION_WIDTH_PX };
  }
  if (isDesktop && platform === 'darwin') {
    return { top: DEFAULT_DARWIN_TITLEBAR_HEIGHT_PX, inlineEnd: 0 };
  }
  return { top: 0, inlineEnd: 0 };
}

export function initDesktopSafeArea(): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
  const apply = () => {
    const { top, inlineEnd } = computeSafeArea();
    const root = document.documentElement;
    root.style.setProperty('--oa-safe-top', `${top}px`);
    root.style.setProperty('--oa-safe-inline-end', `${inlineEnd}px`);
  };

  apply();
  const nav = navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike };
  const wco = nav.windowControlsOverlay;
  wco?.addEventListener?.('geometrychange', apply);
  window.addEventListener('resize', apply);

  return () => {
    wco?.removeEventListener?.('geometrychange', apply);
    window.removeEventListener('resize', apply);
  };
}
