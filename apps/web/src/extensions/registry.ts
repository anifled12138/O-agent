import type {
  ExtensionContributionBucket,
  ExtensionPaletteCommand,
  ExtensionRuntimeStatus,
  ExtensionSettingsTab,
  ExtensionSidebarPage,
  ExtensionSlashCommand,
  MessageDecoratorRegistration,
  RegionMountRegistration,
} from './types';

export interface RegistrySnapshot {
  version: number;
  mounts: RegionMountRegistration[];
  settingsTabs: ExtensionSettingsTab[];
  sidebarPages: ExtensionSidebarPage[];
  slashCommands: ExtensionSlashCommand[];
  paletteCommands: ExtensionPaletteCommand[];
  messageDecorators: MessageDecoratorRegistration[];
  statuses: ExtensionRuntimeStatus[];
  safeMode: boolean;
  safeModeReason: string | null;
}

export function createEmptyBucket(): ExtensionContributionBucket {
  return {
    mounts: [],
    settingsTabs: [],
    sidebarPages: [],
    slashCommands: [],
    paletteCommands: [],
    messageDecorators: [],
    styles: [],
    tokens: [],
    rootClasses: [],
  };
}

/**
 * Atomic, subscription-based contribution store for Open Client Extensions.
 * Supports transactional staging -> commit swaps so a failing reload never wipes active UI.
 */
export class ExtensionContributionRegistry {
  private readonly buckets = new Map<string, ExtensionContributionBucket>();
  private readonly statuses = new Map<string, ExtensionRuntimeStatus>();
  private readonly listeners = new Set<() => void>();
  private readonly appliedTokenKeys = new Set<string>();
  private readonly appliedRootClasses = new Set<string>();
  private safeMode = false;
  private safeModeReason: string | null = null;
  private version = 0;
  private cachedSnapshot: RegistrySnapshot;

  constructor() {
    this.cachedSnapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): RegistrySnapshot => this.cachedSnapshot;

  setSafeMode(active: boolean, reason: string | null = null): void {
    if (this.safeMode === active && this.safeModeReason === reason) return;
    this.safeMode = active;
    this.safeModeReason = reason;
    this.emit();
  }

  setStatus(status: ExtensionRuntimeStatus): void {
    this.statuses.set(status.id, status);
    this.emit();
  }

  removeExtension(extensionId: string): void {
    this.buckets.delete(extensionId);
    this.statuses.delete(extensionId);
    this.syncDocumentStylesAndTokens();
    this.emit();
  }

  commitBucket(extensionId: string, bucket: ExtensionContributionBucket): void {
    this.buckets.set(extensionId, bucket);
    this.syncDocumentStylesAndTokens();
    this.emit();
  }

  clearBucket(extensionId: string): void {
    if (!this.buckets.has(extensionId)) return;
    this.buckets.delete(extensionId);
    this.syncDocumentStylesAndTokens();
    this.emit();
  }

  /**
   * Re-syncs live contributions for an already-committed extension (e.g., if `activate`
   * registers/removes styles, tokens, or mounts asynchronously after initial commit).
   */
  refreshExtension(extensionId: string): void {
    if (!this.buckets.has(extensionId)) return;
    this.syncDocumentStylesAndTokens();
    this.emit();
  }

  private syncDocumentStylesAndTokens(): void {
    if (typeof document === 'undefined') return;
    const activeIds = new Set<string>();

    // Sync inline <style data-oa-ext-inline="...">
    for (const [extId, bucket] of this.buckets.entries()) {
      activeIds.add(extId);
      const css = bucket.styles.join('\n\n').trim();
      const selector = `style[data-oa-ext-inline="${CSS.escape(extId)}"]`;
      let el = document.head.querySelector<HTMLStyleElement>(selector);
      if (!css) {
        el?.remove();
      } else {
        if (!el) {
          el = document.createElement('style');
          el.dataset.oaExtInline = extId;
          document.head.appendChild(el);
        }
        if (el.textContent !== css) el.textContent = css;
      }
    }
    for (const el of document.head.querySelectorAll<HTMLStyleElement>('style[data-oa-ext-inline]')) {
      const id = el.dataset.oaExtInline;
      if (id && !activeIds.has(id)) el.remove();
    }

    // Sync CSS custom property tokens onto :root
    const desiredTokens = new Map<string, string>();
    for (const bucket of this.buckets.values()) {
      for (const tokenMap of bucket.tokens) {
        for (const [prop, val] of Object.entries(tokenMap)) {
          if (!prop.startsWith('--')) continue;
          if (val === null) desiredTokens.delete(prop);
          else desiredTokens.set(prop, val);
        }
      }
    }
    const rootStyle = document.documentElement.style;
    for (const prevKey of this.appliedTokenKeys) {
      if (!desiredTokens.has(prevKey)) {
        rootStyle.removeProperty(prevKey);
        this.appliedTokenKeys.delete(prevKey);
      }
    }
    for (const [key, val] of desiredTokens.entries()) {
      rootStyle.setProperty(key, val);
      this.appliedTokenKeys.add(key);
    }

    // Sync root classes cleanly
    const desiredClasses = new Set<string>();
    for (const bucket of this.buckets.values()) {
      for (const cls of bucket.rootClasses) {
        if (cls.trim()) desiredClasses.add(cls.trim());
      }
    }
    const rootClassList = document.documentElement.classList;
    for (const prevCls of this.appliedRootClasses) {
      if (!desiredClasses.has(prevCls)) {
        rootClassList.remove(prevCls);
        this.appliedRootClasses.delete(prevCls);
      }
    }
    for (const cls of desiredClasses) {
      rootClassList.add(cls);
      this.appliedRootClasses.add(cls);
    }
  }

  private buildSnapshot(): RegistrySnapshot {
    const mounts: RegionMountRegistration[] = [];
    const settingsTabs: ExtensionSettingsTab[] = [];
    const sidebarPages: ExtensionSidebarPage[] = [];
    const slashCommands: ExtensionSlashCommand[] = [];
    const paletteCommands: ExtensionPaletteCommand[] = [];
    const messageDecorators: MessageDecoratorRegistration[] = [];

    for (const bucket of this.buckets.values()) {
      mounts.push(...bucket.mounts);
      settingsTabs.push(...bucket.settingsTabs);
      sidebarPages.push(...bucket.sidebarPages);
      slashCommands.push(...bucket.slashCommands);
      paletteCommands.push(...bucket.paletteCommands);
      messageDecorators.push(...bucket.messageDecorators);
    }

    mounts.sort((a, b) => a.order - b.order);
    settingsTabs.sort((a, b) => a.order - b.order);
    sidebarPages.sort((a, b) => a.order - b.order);
    messageDecorators.sort((a, b) => a.order - b.order);

    const statuses = [...this.statuses.values()].sort((a, b) => a.id.localeCompare(b.id));

    return {
      version: this.version,
      mounts,
      settingsTabs,
      sidebarPages,
      slashCommands,
      paletteCommands,
      messageDecorators,
      statuses,
      safeMode: this.safeMode,
      safeModeReason: this.safeModeReason,
    };
  }

  private emit(): void {
    this.version += 1;
    this.cachedSnapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        console.warn('[OpenUI Registry] subscriber error:', err);
      }
    }
  }
}
