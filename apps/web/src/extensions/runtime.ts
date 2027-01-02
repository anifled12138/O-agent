import { checkExtension } from './maintenance';
import type {
  ClientExtensionErrorInfo,
  ClientExtensionEvent,
  ClientExtensionHostCapabilities,
  ClientExtensionListResponse,
  ClientExtensionReport,
  ClientExtensionTicketResponse,
  ClientExtensionView,
} from '@harness/api-contracts';
import { apiFetch, type ChatSession } from '../api';
import { subscribeAuthSse } from '../services/httpClient';
import { createEmptyBucket, ExtensionContributionRegistry } from './registry';
import { ExtensionScope, type DisposeFn } from './scope';
import type {
  ExtensionContributionBucket,
  ExtensionModuleExports,
  OAgentClientContext,
  OAgentClientHostApi,
  WorkbenchEventMap,
} from './types';

const CLIENT_ID_STORAGE_KEY = 'oa_ext_client_id';
const ACTIVATING_GUARD_KEY = 'oa_ext_activating_guard';

function getOrCreateClientId(): string {
  try {
    const existing = sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing) return existing;
    const next = `cli_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
    sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, next);
    return next;
  } catch {
    return `cli_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function makeBootId(): string {
  return `boot_${Math.random().toString(36).slice(2, 8)}_${Date.now().toString(36)}`;
}

function serializeError(err: unknown): ClientExtensionErrorInfo {
  if (err instanceof Error) {
    return { message: err.message || String(err), stack: err.stack };
  }
  return { message: String(err) };
}

export function detectSafeMode(): { active: boolean; reason: string | null } {
  if (typeof window === 'undefined') return { active: false, reason: null };
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('safe-mode') === '1' || params.get('safeMode') === '1') {
      return { active: true, reason: '已通过安全模式参数 (?safe-mode=1) 启动，所有用户扩展和自定义样式已暂停' };
    }
    const desktopSafe = (window.oDesktop as { safeMode?: boolean; safeModeReason?: string } | undefined);
    if (desktopSafe?.safeMode) {
      return {
        active: true,
        reason: desktopSafe.safeModeReason || '上次启动期间渲染进程异常退出，已自动进入安全模式并暂停扩展',
      };
    }
  } catch {
    // Ignore URL/storage read errors
  }
  return { active: false, reason: null };
}

interface ActiveExtensionRecord {
  id: string;
  view: ClientExtensionView;
  scope: ExtensionScope;
  runtimeError?: string;
  bucket: ExtensionContributionBucket;
  revision: string;
  moduleRevision: string;
  styleRevision: string;
  styleLinkEl: HTMLLinkElement | null;
}

export interface HostBridgeAdapters {
  sessionUpdated?: (id:string,title:string) => void;
  getDark: () => boolean;
  toggleDark: () => void;
  getActiveSession: () => ChatSession | null;
  getRuntimeKind: () => 'local' | 'cloud';
  toast: (msg: string, err?: boolean) => void;
  openWorkspaceFile: (relPath: string) => void;
  requestChatPrompt: (prompt: string) => void;
}

/**
 * Singleton Open UI Client Extension Runtime.
 * Lives outside React render cycles so StrictMode remounts never re-activate extensions.
 */
class OpenUiExtensionRuntime {
  readonly registry = new ExtensionContributionRegistry();
  private readonly clientId = getOrCreateClientId();
  private readonly bootId = makeBootId();
  private readonly activeRecords = new Map<string, ActiveExtensionRecord>();
  private readonly generations = new Map<string, number>();
  private readonly eventListeners = new Map<keyof WorkbenchEventMap, Set<(payload: unknown) => void>>();
  private readonly safeModeInfo = detectSafeMode();

  private started = false;
  private sseAbort: AbortController | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastServerInstanceId = '';
  private lastSeq = -1;

  private hostAdapters: HostBridgeAdapters = {
    getDark: () => document.documentElement.classList.contains('dark'),
    toggleDark: () => {},
    getActiveSession: () => null,
    getRuntimeKind: () => 'local',
    toast: () => {},
    openWorkspaceFile: () => {},
    requestChatPrompt: () => {},
  };

  constructor() {
    if (this.safeModeInfo.active) {
      this.registry.setSafeMode(true, this.safeModeInfo.reason);
    }
  }

  get isSafeMode(): boolean {
    return this.safeModeInfo.active;
  }

  setHostAdapters(next: Partial<HostBridgeAdapters>): void {
    this.hostAdapters = { ...this.hostAdapters, ...next };
  }

  emitWorkbenchEvent<K extends keyof WorkbenchEventMap>(event: K, payload: WorkbenchEventMap[K]): void {
    const set = this.eventListeners.get(event);
    if (!set || set.size === 0) return;
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (err) {
        console.warn(`[OpenUI Event] handler error for ${event}:`, err);
      }
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.notifyDesktopBoot('shellReady');

    if (this.safeModeInfo.active) {
      this.notifyDesktopBoot('extensionsReady', { safeMode: true });
      // Still fetch extension list so the recovery UI can show & disable extensions
      void this.fetchSnapshotOnly();
      return;
    }

    this.connectSse();
  }

  stop(): void {
    this.started = false;
    this.sseAbort?.abort();
    this.sseAbort = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  async refresh(): Promise<void> {
    const res = await apiFetch<ClientExtensionListResponse>('/api/v2/client-extensions');
    await this.applySnapshot(res.extensions, res.serverInstanceId, res.seq);
  }

  private async fetchSnapshotOnly(): Promise<void> {
    try {
      const res = await apiFetch<ClientExtensionListResponse>('/api/v2/client-extensions');
      for (const ext of res.extensions) {
        this.registry.setStatus({
          id: ext.id,
          view: ext,
          phase: 'disabled',
          desiredRevision: ext.revision,
        });
      }
    } catch {
      // Non-fatal in safe mode
    }
  }

  private connectSse(): void {
    if (!this.started) return;
    this.sseAbort?.abort();
    const ctrl = new AbortController();
    this.sseAbort = ctrl;

    void subscribeAuthSse<ClientExtensionEvent>(
      '/api/v2/client-extensions/events',
      (ev) => {
        if (!this.started || ctrl.signal.aborted) return;
        void this.handleEvent(ev);
      },
      { signal: ctrl.signal },
    )
      .catch(() => {
        // Reconnect below
      })
      .finally(() => {
        if (!this.started || this.sseAbort !== ctrl) return;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.started) this.connectSse();
        }, 2500);
      });
  }

  activeSession() { return this.hostAdapters.getActiveSession(); }

  private async handleEvent(ev: ClientExtensionEvent): Promise<void> {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'snapshot') {
      await this.applySnapshot(ev.extensions, ev.serverInstanceId, ev.seq);
      return;
    }
    if (
      this.lastServerInstanceId &&
      ev.serverInstanceId === this.lastServerInstanceId &&
      ev.seq <= this.lastSeq
    ) {
      return;
    }
    this.lastServerInstanceId = ev.serverInstanceId;
    this.lastSeq = ev.seq;

    if (ev.type === 'session-updated') {
      this.hostAdapters.sessionUpdated?.(ev.sessionId,ev.title);
    } else if (ev.type === 'notification') {
      this.hostAdapters.toast('扩展通知：' + ev.message);
    } else if (ev.type === 'changed') {
      await this.reconcileExtension(ev.extension);
    } else if (ev.type === 'disabled') {
      this.deactivateExtension(ev.id, 'disabled');
    } else if (ev.type === 'removed') {
      this.deactivateExtension(ev.id, 'removed');
    }
  }

  private async applySnapshot(
    extensions: ClientExtensionView[],
    serverInstanceId: string,
    seq: number,
  ): Promise<void> {
    this.lastServerInstanceId = serverInstanceId;
    this.lastSeq = seq;

    const incomingIds = new Set(extensions.map((e) => e.id));
    for (const activeId of [...this.activeRecords.keys()]) {
      if (!incomingIds.has(activeId)) {
        this.deactivateExtension(activeId, 'removed');
      }
    }

    await Promise.all(extensions.map((ext) => this.reconcileExtension(ext)));
    this.notifyDesktopBoot('extensionsReady', { count: this.activeRecords.size });
  }

  private nextGeneration(id: string): number {
    const next = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, next);
    return next;
  }

  private isCurrentGeneration(id: string, gen: number): boolean {
    return this.generations.get(id) === gen;
  }

  private deactivateExtension(id: string, reason: 'disabled' | 'removed'): void {
    this.nextGeneration(id);
    const active = this.activeRecords.get(id);
    if (active) {
      active.scope.dispose();
      active.styleLinkEl?.remove();
      this.activeRecords.delete(id);
    }
    if (reason === 'removed') {
      this.registry.removeExtension(id);
    } else {
      this.registry.clearBucket(id);
      if (active) {
        this.registry.setStatus({
          id,
          view: { ...active.view, enabled: false },
          phase: 'disabled',
          desiredRevision: active.revision,
        });
      }
    }
  }

  private async reconcileExtension(ext: ClientExtensionView): Promise<void> {
    if (this.safeModeInfo.active) {
      this.registry.setStatus({
        id: ext.id,
        view: ext,
        phase: 'disabled',
        desiredRevision: ext.revision,
      });
      return;
    }

    if (!ext.enabled || !ext.trusted || ext.error) {
      this.nextGeneration(ext.id);
      const existing = this.activeRecords.get(ext.id);
      if (existing) {
        existing.scope.dispose();
        existing.styleLinkEl?.remove();
        this.activeRecords.delete(ext.id);
        this.registry.clearBucket(ext.id);
      }
      this.registry.setStatus({
        id: ext.id,
        view: ext,
        phase: ext.error ? 'degraded' : 'disabled',
        desiredRevision: ext.revision,
        lastError: ext.error ? { message: ext.error } : undefined,
      });
      return;
    }

    const existing = this.activeRecords.get(ext.id);

    // No-op if exact revision and source already active
    if (
      existing &&
      existing.revision === ext.revision &&
      existing.view.activeSource === ext.activeSource
    ) {
      existing.view = ext;
      const status = this.registry.getSnapshot().statuses.find(s => s.id === ext.id);
      if (status?.desiredRevision === ext.revision && status.phase !== 'active') return;
      this.registry.setStatus({
        id: ext.id,
        view: ext,
        phase: 'active',
        desiredRevision: ext.revision,
        appliedRevision: existing.revision,
        appliedModuleRevision: existing.moduleRevision,
        appliedStyleRevision: existing.styleRevision,
      });
      return;
    }

    const gen = this.nextGeneration(ext.id);

    // CSS-only fast path: swap stylesheet without re-running ESM activate() or interrupting chat!
    if (
      existing &&
      existing.view.activeSource === ext.activeSource &&
      existing.moduleRevision === ext.moduleRevision &&
      existing.styleRevision !== ext.styleRevision
    ) {
      try {
        const ticket = await apiFetch<ClientExtensionTicketResponse>(
          `/api/v2/client-extensions/${encodeURIComponent(ext.id)}/ticket`,
          { method: 'POST' },
        );
        if (!this.isCurrentGeneration(ext.id, gen)) return;

        const nextLink = ticket.styleUrl ? await this.mountStylesheetLink(ext.id, ticket.styleUrl) : null;
        if (!this.isCurrentGeneration(ext.id, gen)) {
          nextLink?.remove();
          return;
        }
        existing.styleLinkEl?.remove();
        existing.styleLinkEl = nextLink;
        existing.revision = ext.revision;
        existing.styleRevision = ext.styleRevision;
        existing.view = ext;

        void this.verifyActivation(ext, gen);
        return;
      } catch (err) {
        const errorInfo = serializeError(err);
        this.registry.setStatus({
          id: ext.id,
          view: ext,
          phase: 'degraded',
          desiredRevision: ext.revision,
          appliedRevision: existing.revision,
          appliedModuleRevision: existing.moduleRevision,
          appliedStyleRevision: existing.styleRevision,
          lastError: errorInfo,
        });
        void this.sendReport(ext.id, {
          clientId: this.clientId,
          bootId: this.bootId,
          generation: gen,
          source: ext.activeSource,
          attemptedRevision: ext.revision,
          appliedRevision: existing.revision,
          phase: 'degraded',
          lastError: errorInfo,
        });
        return;
      }
    }

    // Transactional Staging Activation: prepare new Scope + import + activate BEFORE disposing old!
    this.registry.setStatus({
      id: ext.id,
      view: ext,
      phase: 'activating',
      desiredRevision: ext.revision,
      appliedRevision: existing?.revision,
      appliedModuleRevision: existing?.moduleRevision,
      appliedStyleRevision: existing?.styleRevision,
    });
    this.notifyDesktopBoot('activating', { pluginId: ext.id, revision: ext.revision });
    this.setActivatingGuard(ext.id, ext.revision);

    const stagingScope = new ExtensionScope();
    const stagingBucket = createEmptyBucket();
    let stagingCommitted = false;
    let stagingStyleLink: HTMLLinkElement | null = null;

    try {
      const ticket = await apiFetch<ClientExtensionTicketResponse>(
        `/api/v2/client-extensions/${encodeURIComponent(ext.id)}/ticket`,
        { method: 'POST' },
      );
      if (!this.isCurrentGeneration(ext.id, gen)) {
        stagingScope.dispose();
        return;
      }

      if (ticket.styleUrl) {
        stagingStyleLink = await this.mountStylesheetLink(ext.id, ticket.styleUrl);
        if (!this.isCurrentGeneration(ext.id, gen)) {
          stagingStyleLink.remove();
          stagingScope.dispose();
          return;
        }
      }

      const mod = (await import(/* @vite-ignore */ ticket.entryUrl)) as ExtensionModuleExports;
      if (!this.isCurrentGeneration(ext.id, gen)) {
        stagingStyleLink?.remove();
        stagingScope.dispose();
        return;
      }

      const activateFn = typeof mod.activate === 'function' ? mod.activate : typeof mod.default === 'function' ? mod.default : null;
      if (!activateFn) {
        throw new Error(`扩展 ${ext.id} 的入口模块未导出 activate(ctx) 函数`);
      }

      const ctx = this.createClientContext(ext, stagingScope, stagingBucket, () => {
        if (stagingCommitted && this.isCurrentGeneration(ext.id, gen)) {
          this.registry.refreshExtension(ext.id);
        }
      });

      await activateFn(ctx);

      if (!this.isCurrentGeneration(ext.id, gen)) {
        stagingStyleLink?.remove();
        stagingScope.dispose();
        return;
      }

      // Atomic commit: swap bucket into registry, THEN cleanly dispose previous active revision
      stagingCommitted = true;
      const previous = this.activeRecords.get(ext.id);
      this.activeRecords.set(ext.id, {
        id: ext.id,
        view: ext,
        scope: stagingScope,
        bucket: stagingBucket,
        revision: ext.revision,
        moduleRevision: ext.moduleRevision,
        styleRevision: ext.styleRevision,
        styleLinkEl: stagingStyleLink,
      });
      // Activation may succeed while the first interaction throws. Attribute only frames from
      // this exact ticket and module revision. Never send capability URLs or stack traces.
      const moduleRoot = new URL('/ext-client/' + ticket.ticket + '/' + ticket.moduleRevision + '/', location.href).href;
      const fault = (url: string, reason: unknown, line?: number) => {
        const record = this.activeRecords.get(ext.id);
        if (!record || record.scope !== stagingScope || record.runtimeError || !url.startsWith(moduleRoot)) return;
        const file = url.slice(moduleRoot.length).split(/[?#:]/)[0];
        const name = reason instanceof ReferenceError ? 'ReferenceError' :
          reason instanceof TypeError ? 'TypeError' : 'Error';
        record.runtimeError = name + ' in ' + file + (line ? ' L' + line : '');
        void this.verifyActivation(record.view, this.generations.get(ext.id)!);
      };
      stagingScope.listen(window, 'error', e => {
        if (e instanceof ErrorEvent) fault(e.filename, e.error, e.lineno);
      });
      stagingScope.listen(window, 'unhandledrejection', e => {
        if (!(e.reason instanceof Error)) return;
        const frame = e.reason.stack?.split('\n').slice(1).find(row => row.includes(moduleRoot));
        if (frame) fault(frame.slice(frame.indexOf(moduleRoot)), e.reason);
      });
      this.registry.commitBucket(ext.id, stagingBucket);
      if (previous) {
        previous.scope.dispose();
        previous.styleLinkEl?.remove();
      }
      this.clearActivatingGuard();

      void this.verifyActivation(ext, gen);
    } catch (err) {
      // Rollback ONLY staging scope & link — keep previous working revision alive!
      stagingScope.dispose();
      stagingStyleLink?.remove();
      this.clearActivatingGuard();

      if (!this.isCurrentGeneration(ext.id, gen)) return;

      const errorInfo = serializeError(err);
      const surviving = this.activeRecords.get(ext.id);
      this.registry.setStatus({
        id: ext.id,
        view: ext,
        phase: 'degraded',
        desiredRevision: ext.revision,
        appliedRevision: surviving?.revision,
        appliedModuleRevision: surviving?.moduleRevision,
        appliedStyleRevision: surviving?.styleRevision,
        lastError: errorInfo,
      });

      void this.sendReport(ext.id, {
        clientId: this.clientId,
        bootId: this.bootId,
        generation: gen,
        source: ext.activeSource,
        attemptedRevision: ext.revision,
        appliedRevision: surviving?.revision,
        phase: 'degraded',
        lastError: errorInfo,
      });
    }
  }

  private async verifyActivation(ext: ClientExtensionView, gen: number) {
    const current = () => this.isCurrentGeneration(ext.id, gen);
    const identity = { clientId: this.clientId, bootId: this.bootId, generation: gen, source: ext.activeSource };
    const report = async (message?: string, repair?: string) => {
      if (!current()) return;
      message = this.activeRecords.get(ext.id)?.runtimeError ?? message;
      const phase = message ? 'degraded' : 'active';
      const lastError = message ? { message } : undefined;
      this.registry.setStatus({
        id: ext.id, view: ext, phase, lastError, desiredRevision: ext.revision, appliedRevision: ext.revision,
        appliedModuleRevision: ext.moduleRevision, appliedStyleRevision: ext.styleRevision,
      });
      await this.sendReport(ext.id, {
        ...identity, attemptedRevision: ext.revision, appliedRevision: ext.revision, phase, lastError, repair,
      });
    };
    try {
      const fault = this.activeRecords.get(ext.id)?.runtimeError;
      if (fault) return report(fault);
      const verify = !!ext.client.maintenance || ext.id === 'oa.wallpaper';
      if (verify) this.registry.setStatus({
        id: ext.id, view: ext, phase: 'activating', desiredRevision: ext.revision,
      });
      const link = this.activeRecords.get(ext.id)?.styleLinkEl ?? null;
      const repair = verify
        ? await checkExtension(ext, link, { ...identity, revision: ext.revision }, current, report)
        : undefined;
      await report(undefined, repair);
    } catch (err) {
      await report(serializeError(err).message);
    }
  }

  private mountStylesheetLink(extensionId: string, href: string): Promise<HTMLLinkElement> {
    return new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.dataset.oaExtLink = extensionId;
      link.onload = () => resolve(link);
      link.onerror = () => {
        link.remove();
        reject(new Error(`加载扩展样式表失败: ${href}`));
      };
      document.head.appendChild(link);
    });
  }

  private createClientContext(
    ext: ClientExtensionView,
    scope: ExtensionScope,
    bucket: ExtensionContributionBucket,
    notifyLiveMutation: () => void,
  ): OAgentClientContext {
    let localSeq = 0;
    const isDesktop = Boolean(window.oDesktop?.isDesktop);
    const runtimeKind = this.hostAdapters.getRuntimeKind();

    const capabilities: ClientExtensionHostCapabilities = {
      runtimeKind,
      isDesktop,
      canPickLocalFile: Boolean(isDesktop && window.oDesktop?.pickFile),
      canPickLocalDirectory: Boolean(isDesktop && window.oDesktop?.pickDirectory),
      canOpenLocalPath: Boolean(isDesktop && window.oDesktop?.openPath),
      canUploadMedia: true,
    };

    const kvPrefix = `oa_ext_kv:${ext.id}:`;

    const invoke: OAgentClientHostApi['invoke'] = (capability, input) =>
      apiFetch('/api/v2/client-extensions/' + encodeURIComponent(ext.id) + '/invoke', {
        method: 'POST', signal: scope.signal,
        body: JSON.stringify({ capability, input, source: ext.activeSource, moduleRevision: ext.moduleRevision }),
      });
    const host: OAgentClientHostApi = {
      capabilities,
      invoke,
      workflowSettings: async settings => (await apiFetch<{ settings:Record<string,unknown> }>(
        '/api/v2/client-extensions/' + encodeURIComponent(ext.id) + '/workflow-settings',
        { signal:scope.signal, ...(settings ? {method:'PUT', body:JSON.stringify({settings,
          source:ext.activeSource,moduleRevision:ext.moduleRevision})} : {}) })).settings,
      runWorkflow: (name,sessionId) => apiFetch('/api/v2/client-extensions/' + encodeURIComponent(ext.id) +
        '/workflows/' + encodeURIComponent(name), { method:'POST', signal:scope.signal,
          body:JSON.stringify({ sessionId,source:ext.activeSource,moduleRevision:ext.moduleRevision }) }),
      listCapabilities: async () => (await apiFetch<{
        capabilities: import('@harness/api-contracts').ExtensionCapability[];
      }>('/api/v2/client-extensions/capabilities', { signal: scope.signal })).capabilities,
      complete: input => invoke<{ content: string }>('model.complete', input),
      apiFetch: <T = unknown>(url: string, init?: RequestInit) => apiFetch<T>(url, init),
      toast: (msg, isError) => this.hostAdapters.toast(msg, isError),
      openWorkspaceFile: (relPath) => this.hostAdapters.openWorkspaceFile(relPath),
      requestChatPrompt: (prompt) => this.hostAdapters.requestChatPrompt(prompt),
      toggleDark: () => this.hostAdapters.toggleDark(),
      getTheme: () => (this.hostAdapters.getDark() ? 'dark' : 'light'),
      getActiveSession: () => this.hostAdapters.getActiveSession(),
      media: {
        pickFile: async (options) => {
          if (!window.oDesktop?.pickFile) return null;
          return window.oDesktop.pickFile(options);
        },
        pickDirectory: async () => {
          if (!window.oDesktop?.pickDirectory) return null;
          return window.oDesktop.pickDirectory();
        },
        openPath: async (targetPath) => {
          if (!window.oDesktop?.openPath) return false;
          return window.oDesktop.openPath(targetPath);
        },
        upload: async (file) => {
          const form = new FormData();
          form.append('file', file);
          return apiFetch('/api/v2/settings/appearance/upload', { method: 'POST', body: form });
        },
        listLibrary: async () => apiFetch('/api/v2/settings/appearance/library'),
      },
      kv: {
        get: async <T = unknown>(key: string) => {
          try {
            const raw = localStorage.getItem(kvPrefix + key);
            return raw ? (JSON.parse(raw) as T) : null;
          } catch {
            return null;
          }
        },
        set: async (key: string, value: unknown) => {
          localStorage.setItem(kvPrefix + key, JSON.stringify(value));
        },
        delete: async (key: string) => {
          localStorage.removeItem(kvPrefix + key);
        },
      },
    };

    const removeItem = <T>(arr: T[], item: T): DisposeFn => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        const idx = arr.indexOf(item);
        if (idx >= 0) {
          arr.splice(idx, 1);
          notifyLiveMutation();
        }
      };
      return scope.onDispose(cleanup);
    };

    return {
      apiVersion: '1.0.0',
      extensionId: ext.id,
      version: ext.version,
      source: ext.activeSource,
      revision: ext.revision,
      signal: scope.signal,
      host,
      onDispose: (fn) => scope.onDispose(fn),
      listen: (target, type, listener, options) => scope.listen(target, type, listener, options),
      interval: (fn, ms) => scope.interval(fn, ms),
      timeout: (fn, ms) => scope.timeout(fn, ms),

      mount: (region, renderOrNode, options) => {
        const key = `${ext.id}:mount:${++localSeq}`;
        const render =
          typeof renderOrNode === 'function'
            ? renderOrNode
            : ({ container }: { container: HTMLElement }) => {
                container.appendChild(renderOrNode);
                return () => renderOrNode.remove();
              };
        const item = {
          key,
          extensionId: ext.id,
          region,
          position: options?.position ?? 'after',
          order: options?.order ?? 0,
          render,
        };
        bucket.mounts.push(item);
        notifyLiveMutation();
        return removeItem(bucket.mounts, item);
      },

      addStyle: (css) => {
        bucket.styles.push(css);
        notifyLiveMutation();
        return removeItem(bucket.styles, css);
      },

      setTokens: (tokens) => {
        const copy = { ...tokens };
        bucket.tokens.push(copy);
        notifyLiveMutation();
        return removeItem(bucket.tokens, copy);
      },

      addRootClass: (className) => {
        bucket.rootClasses.push(className);
        notifyLiveMutation();
        return removeItem(bucket.rootClasses, className);
      },

      registerSettingsTab: (spec) => {
        const item = {
          key: `${ext.id}:settings:${spec.id}`,
          extensionId: ext.id,
          id: spec.id,
          title: spec.title,
          icon: spec.icon,
          order: spec.order ?? 10,
          render: spec.render,
        };
        bucket.settingsTabs.push(item);
        notifyLiveMutation();
        return removeItem(bucket.settingsTabs, item);
      },

      registerSidebarPage: (spec) => {
        const item = {
          key: `${ext.id}:sidebar:${spec.id}`,
          extensionId: ext.id,
          id: spec.id,
          title: spec.title,
          icon: spec.icon,
          order: spec.order ?? 10,
          render: spec.render,
        };
        bucket.sidebarPages.push(item);
        notifyLiveMutation();
        return removeItem(bucket.sidebarPages, item);
      },

      registerSlashCommand: (spec) => {
        const item = {
          key: `${ext.id}:slash:${spec.id}`,
          extensionId: ext.id,
          ...spec,
        };
        bucket.slashCommands.push(item);
        notifyLiveMutation();
        return removeItem(bucket.slashCommands, item);
      },

      registerCommand: (spec) => {
        const item = {
          key: `${ext.id}:cmd:${spec.id}`,
          extensionId: ext.id,
          ...spec,
        };
        bucket.paletteCommands.push(item);
        notifyLiveMutation();
        return removeItem(bucket.paletteCommands, item);
      },

      decorateMessage: (spec) => {
        const item = {
          key: `${ext.id}:msg:${++localSeq}`,
          extensionId: ext.id,
          position: spec.position ?? 'after-content',
          order: spec.order ?? 0,
          match: spec.match,
          mount: spec.mount,
        };
        bucket.messageDecorators.push(item);
        notifyLiveMutation();
        return removeItem(bucket.messageDecorators, item);
      },

      events: {
        on: (event, handler) => {
          let set = this.eventListeners.get(event);
          if (!set) {
            set = new Set();
            this.eventListeners.set(event, set);
          }
          const wrapped = handler as (payload: unknown) => void;
          set.add(wrapped);
          return scope.onDispose(() => {
            set?.delete(wrapped);
          });
        },
      },
    };
  }

  private async sendReport(extensionId: string, report: ClientExtensionReport): Promise<void> {
    try {
      await apiFetch(`/api/v2/client-extensions/${encodeURIComponent(extensionId)}/report`, {
        method: 'POST',
        body: JSON.stringify(report),
      });
    } catch {
      // Non-fatal if server restarted or disconnected
    }
  }

  private setActivatingGuard(id: string, revision: string): void {
    try {
      sessionStorage.setItem(ACTIVATING_GUARD_KEY, JSON.stringify({ id, revision, at: Date.now() }));
    } catch {
      // Ignore storage errors
    }
  }

  private clearActivatingGuard(): void {
    try {
      sessionStorage.removeItem(ACTIVATING_GUARD_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  private notifyDesktopBoot(phase: 'shellReady' | 'activating' | 'extensionsReady', meta?: Record<string, unknown>): void {
    try {
      const desktop = window.oDesktop as {
        reportBootPhase?: (p: string, m?: Record<string, unknown>) => Promise<void>;
      } | undefined;
      void desktop?.reportBootPhase?.(phase, meta);
    } catch {
      // Ignore non-desktop
    }
  }
}

export const extensionRuntime = new OpenUiExtensionRuntime();
