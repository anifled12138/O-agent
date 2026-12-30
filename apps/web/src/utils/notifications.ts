import {
  notificationSettingsApi,
  type DesktopNotificationSettingsView,
} from '../services/platformApi';

const DEFAULT_SETTINGS: DesktopNotificationSettingsView = {
  notifyOnTaskComplete: true,
  notifyOnAskUser: true,
  notifySound: true,
};

let cachedSettings: DesktopNotificationSettingsView = { ...DEFAULT_SETTINGS };
let audioCtx: AudioContext | null = null;

export function getNotificationSettingsSnapshot(): DesktopNotificationSettingsView {
  return cachedSettings;
}

export function setNotificationSettingsCache(next: DesktopNotificationSettingsView): void {
  cachedSettings = { ...next };
}

export async function loadNotificationSettings(): Promise<DesktopNotificationSettingsView> {
  const res = await notificationSettingsApi.get();
  if (res.source === 'live' && res.data) {
    cachedSettings = { ...res.data };
  }
  return cachedSettings;
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

/** Synthesizes a subtle, pleasant chime without external audio assets. */
export function playNotificationChime(kind: 'complete' | 'attention'): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  try {
    const now = ctx.currentTime;
    const notes =
      kind === 'complete'
        ? [
            { freq: 523.25, start: 0, duration: 0.14, gain: 0.08 }, // C5
            { freq: 659.25, start: 0.11, duration: 0.16, gain: 0.08 }, // E5
            { freq: 783.99, start: 0.22, duration: 0.28, gain: 0.07 }, // G5
          ]
        : [
            { freq: 587.33, start: 0, duration: 0.14, gain: 0.09 }, // D5
            { freq: 880.0, start: 0.15, duration: 0.22, gain: 0.09 }, // A5
          ];
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.start);
      amp.gain.setValueAtTime(0.0001, now + note.start);
      amp.gain.exponentialRampToValueAtTime(note.gain, now + note.start + 0.02);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.duration);
      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(now + note.start);
      osc.stop(now + note.start + note.duration + 0.02);
    }
  } catch {
    // Audio playback can be blocked prior to user gesture; ignore silently.
  }
}

function isWindowInBackground(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden || !document.hasFocus();
}

export async function dispatchDesktopNotification(params: {
  kind: 'task_complete' | 'ask_user';
  title: string;
  body: string;
  sessionId?: string;
  force?: boolean;
}): Promise<boolean> {
  const prefs = cachedSettings;
  if (!params.force) {
    if (params.kind === 'task_complete' && !prefs.notifyOnTaskComplete) return false;
    if (params.kind === 'ask_user' && !prefs.notifyOnAskUser) return false;
  }

  const background = isWindowInBackground();
  if (prefs.notifySound && (params.force || background || params.kind === 'ask_user')) {
    playNotificationChime(params.kind === 'task_complete' ? 'complete' : 'attention');
  }

  // Only pop an OS banner when the user is not actively focused on the window (or when testing).
  if (!params.force && !background) return false;

  if (typeof window !== 'undefined' && window.oDesktop?.notify) {
    try {
      return await window.oDesktop.notify({
        title: params.title,
        body: params.body,
        sessionId: params.sessionId,
        silent: true,
      });
    } catch {
      return false;
    }
  }

  if (typeof window !== 'undefined' && 'Notification' in window) {
    try {
      let perm = window.Notification.permission;
      if (perm === 'default' && params.force) {
        perm = await window.Notification.requestPermission();
      }
      if (perm === 'granted') {
        const toast = new window.Notification(params.title, {
          body: params.body,
          silent: true,
        });
        toast.onclick = () => {
          window.focus();
          if (params.sessionId) {
            window.dispatchEvent(
              new CustomEvent('desktop:focus-session', { detail: { sessionId: params.sessionId } }),
            );
          }
        };
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}
