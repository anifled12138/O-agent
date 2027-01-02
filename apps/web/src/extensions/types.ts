import type {
  ExtensionCapability,
  ClientExtensionErrorInfo,
  ClientExtensionHostCapabilities,
  ClientExtensionPhase,
  ClientExtensionRegion,
  ClientExtensionSource,
  ClientExtensionView,
} from '@harness/api-contracts';
import type { ChatMessageItem, ChatSession } from '../api';
import type { DisposeFn } from './scope';

export type OutletPosition = 'before' | 'after' | 'replace-empty';

export interface MountContext {
  container: HTMLElement;
  signal: AbortSignal;
  dark: boolean;
}

export type MountRenderer = (ctx: MountContext) => void | DisposeFn;

export interface RegionMountRegistration {
  key: string;
  extensionId: string;
  region: ClientExtensionRegion;
  position: OutletPosition;
  order: number;
  render: MountRenderer;
}

export interface ExtensionSettingsTab {
  key: string;
  extensionId: string;
  id: string;
  title: string;
  icon?: string;
  order: number;
  render: (container: HTMLElement, signal: AbortSignal) => void | DisposeFn;
}

export interface ExtensionSidebarPage {
  key: string;
  extensionId: string;
  id: string;
  title: string;
  icon?: string;
  order: number;
  render: (container: HTMLElement, signal: AbortSignal) => void | DisposeFn;
}

export interface ExtensionSlashCommand {
  key: string;
  extensionId: string;
  id: string;
  command: string;
  label: string;
  description: string;
  run: (args?: string) => void | Promise<void>;
}

export interface ExtensionPaletteCommand {
  key: string;
  extensionId: string;
  id: string;
  title: string;
  subtitle?: string;
  keywords?: string[];
  run: () => void | Promise<void>;
}

export interface MessageDecoratorInstance {
  update?: (nextMessage: ChatMessageItem) => void;
  dispose?: () => void;
}

export interface MessageDecoratorRegistration {
  key: string;
  extensionId: string;
  position: 'before-content' | 'after-content';
  order: number;
  match?: (message: ChatMessageItem) => boolean;
  mount: (ctx: {
    message: ChatMessageItem;
    container: HTMLElement;
    signal: AbortSignal;
    dark: boolean;
  }) => void | DisposeFn | MessageDecoratorInstance;
}

export interface WorkbenchEventMap {
  'theme:change': { dark: boolean };
  'session:change': { session: ChatSession | null };
  'page:change': { page: string };
  'stream:start': { sessionId: string };
  'stream:end': { sessionId: string };
}

export interface ExtensionMediaHost {
  pickFile: (options?: {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }) => Promise<string | null>;
  pickDirectory: () => Promise<string | null>;
  openPath: (targetPath: string) => Promise<boolean>;
  upload: (file: File) => Promise<{
    ok: boolean;
    name: string;
    path: string;
    mediaKind: 'image' | 'video';
    size: number;
    mediaUrl: string | null;
  }>;
  listLibrary: () => Promise<{
    items: import('../state/useAppearance').AppearanceLibraryItem[];
    libraryDir: string;
    uploadedDir: string;
  }>;
}

export interface OAgentClientHostApi {
  readonly capabilities: ClientExtensionHostCapabilities;
  workflowSettings: (settings?: Record<string,unknown>) => Promise<Record<string,unknown>>;
  runWorkflow: (name: string, sessionId: string) => Promise<{ id: string; status: string; detail?: string; output?: unknown }>;
  listCapabilities: () => Promise<ExtensionCapability[]>;
  invoke: <T = unknown>(capability: string, input: Record<string, unknown>) => Promise<T>;
  complete: (input: { sessionId: string; messages: { role: 'system' | 'user' | 'assistant'; content: string }[] }) => Promise<{ content: string }>;
  apiFetch: <T = unknown>(url: string, init?: RequestInit) => Promise<T>;
  toast: (message: string, isError?: boolean) => void;
  openWorkspaceFile: (relPath: string) => void;
  requestChatPrompt: (prompt: string) => void;
  toggleDark: () => void;
  getTheme: () => 'light' | 'dark';
  getActiveSession: () => ChatSession | null;
  media: ExtensionMediaHost;
  kv: {
    get: <T = unknown>(key: string) => Promise<T | null>;
    set: (key: string, value: unknown) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
}

export interface OAgentClientContext {
  readonly apiVersion: '1.0.0';
  readonly extensionId: string;
  readonly version: string;
  readonly source: ClientExtensionSource;
  readonly revision: string;
  readonly signal: AbortSignal;
  readonly host: OAgentClientHostApi;

  onDispose: (fn: DisposeFn) => DisposeFn;
  listen: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => DisposeFn;
  interval: (fn: () => void, ms: number) => DisposeFn;
  timeout: (fn: () => void, ms: number) => DisposeFn;

  /** Mount native DOM / Video / Canvas into any semantic React-managed Outlet region. */
  mount: (
    region: ClientExtensionRegion,
    renderOrNode: HTMLElement | MountRenderer,
    options?: { position?: OutletPosition; order?: number },
  ) => DisposeFn;

  /** Inject scoped CSS text automatically cleaned up on dispose or hot reload. */
  addStyle: (css: string) => DisposeFn;

  /** Apply CSS custom properties (`--oa-*` tokens) cleanly to documentElement. */
  setTokens: (tokens: Record<string, string | null>) => DisposeFn;

  /** Add/remove a CSS class on `document.documentElement` with automatic cleanup. */
  addRootClass: (className: string) => DisposeFn;

  registerSettingsTab: (spec: {
    id: string;
    title: string;
    icon?: string;
    order?: number;
    render: (container: HTMLElement, signal: AbortSignal) => void | DisposeFn;
  }) => DisposeFn;

  registerSidebarPage: (spec: {
    id: string;
    title: string;
    icon?: string;
    order?: number;
    render: (container: HTMLElement, signal: AbortSignal) => void | DisposeFn;
  }) => DisposeFn;

  registerSlashCommand: (spec: {
    id: string;
    command: string;
    label: string;
    description: string;
    run: (args?: string) => void | Promise<void>;
  }) => DisposeFn;

  registerCommand: (spec: {
    id: string;
    title: string;
    subtitle?: string;
    keywords?: string[];
    run: () => void | Promise<void>;
  }) => DisposeFn;

  decorateMessage: (spec: {
    position?: 'before-content' | 'after-content';
    order?: number;
    match?: (message: ChatMessageItem) => boolean;
    mount: MessageDecoratorRegistration['mount'];
  }) => DisposeFn;

  events: {
    on: <K extends keyof WorkbenchEventMap>(
      event: K,
      handler: (payload: WorkbenchEventMap[K]) => void,
    ) => DisposeFn;
  };
}

export interface ExtensionContributionBucket {
  mounts: RegionMountRegistration[];
  settingsTabs: ExtensionSettingsTab[];
  sidebarPages: ExtensionSidebarPage[];
  slashCommands: ExtensionSlashCommand[];
  paletteCommands: ExtensionPaletteCommand[];
  messageDecorators: MessageDecoratorRegistration[];
  styles: string[];
  tokens: Array<Record<string, string | null>>;
  rootClasses: string[];
}

export interface ExtensionRuntimeStatus {
  id: string;
  view: ClientExtensionView;
  phase: ClientExtensionPhase;
  desiredRevision: string;
  appliedRevision?: string;
  appliedModuleRevision?: string;
  appliedStyleRevision?: string;
  lastError?: ClientExtensionErrorInfo;
}

export interface ExtensionModuleExports {
  activate?: (ctx: OAgentClientContext) => void | Promise<void>;
  default?: (ctx: OAgentClientContext) => void | Promise<void>;
}
