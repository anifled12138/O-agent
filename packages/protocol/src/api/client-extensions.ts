/**
 * Browser-safe Open Client Extension Runtime contracts.
 * Zero `node:*` imports allowed.
 *
 * Dual-tier UI extension model:
 * - Trusted Client Extension (`execution: 'trusted-main'`): Native ESM loaded in the main renderer
 *   for user/AI `.dev/` live-edit workflows and explicitly trusted bundles.
 * - Portable UI Panel (`uiPanels`): Existing sandboxed/declarative panels for untrusted third-party bundles.
 */

export type ClientExtensionExecution = 'trusted-main';

export type ClientExtensionSource = 'builtin' | 'installed' | 'dev';

export type ClientExtensionPhase =
  | 'activating'
  | 'active'
  | 'degraded'
  | 'disabled'
  | 'quarantined';

export type ClientExtensionRegion =
  | 'root'
  | 'background'
  | 'overlay'
  | 'sidebar'
  | 'sidebar-header'
  | 'sidebar-sessions'
  | 'sidebar-footer'
  | 'topbar'
  | 'topbar-left'
  | 'topbar-actions'
  | 'chat-stage'
  | 'chat-messages'
  | 'chat-rail'
  | 'composer'
  | 'composer-toolbar'
  | 'composer-telemetry'
  | 'right-drawer'
  | 'settings'
  | (string & {});

export interface ExtensionCapability {
  id: string;
  description: string;
  revision: string;
  inputSchema: import('../capability.js').JsonSchema;
}
export interface ExtensionPolicy {
  scope: 'once' | 'session' | 'workspace' | 'version';
  sessionId?: string;
  maxCalls?: number;
  budgetMicros?: number;
  costPerCallMicros?: number;
}
export interface ExtensionWorkflow {
  id: string;
  on: string;
  cron?: string;
  timezone?: string;
  steps: { use: string; map: string }[];
  save?: string;
}
export interface ExtensionAccess {
  policy?: ExtensionPolicy;
  canRevoke: boolean;
  description?: string;
  id: string;
  purpose: string;
  revision?: string;
  allowed: boolean;
}

export interface ClientExtensionManifestSpec {
  /** Capability ID to user-visible purpose. Declaration never grants access. */
  capabilityRequests?: Record<string, string>;
  workflows?: ExtensionWorkflow[];
  /** Compatibility shorthand for capabilityRequests['model.complete']. */
  modelPurpose?: string;
  /** Always-present mount to verify after activation. Never a free-form DOM selector. */
  maintenance?: {
    region: ClientExtensionRegion;
    className: string;
    requireText?: boolean;
    repair: 'observe' | 'visibility';
  };
  /** Relative POSIX path to browser ESM entry module (e.g. "client/entry.mjs"). */
  entry: string;
  /** Optional relative POSIX path to stylesheet (e.g. "client/style.css"). */
  style?: string;
  /** Compatible host API SemVer range (e.g. "^1.0.0"). */
  hostApi?: string;
  /** Explicit main-renderer execution declaration. */
  execution: ClientExtensionExecution;
}

export interface ClientExtensionErrorInfo {
  message: string;
  stack?: string;
}

export interface ClientExtensionReport {
  /** Verified in-memory stylesheet repair, scoped to this boot and revision. */
  repair?: string;
  clientId: string;
  bootId: string;
  generation: number;
  source: ClientExtensionSource;
  attemptedRevision: string;
  appliedRevision?: string;
  phase: ClientExtensionPhase;
  lastError?: ClientExtensionErrorInfo;
}

export interface ClientExtensionStoredReport extends ClientExtensionReport {
  reportedAt: string;
  online: boolean;
}

export interface ClientExtensionView {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  /** Active source currently selected for rendering (builtin | installed | dev). */
  activeSource: ClientExtensionSource;
  hasBuiltin: boolean;
  hasInstalled: boolean;
  installedVersion?: string;
  hasDev: boolean;
  devDir?: string;
  /** Persisted explicit toggle controlling whether `.dev/<id>/` overrides installed/builtin. */
  devEnabled: boolean;
  enabled: boolean;
  /** Whether the active source is trusted to execute in the main renderer. */
  trusted: boolean;
  modelAllowed?: boolean;
  access?: ExtensionAccess[];
  trustReason?: string;
  client: ClientExtensionManifestSpec;
  /** Combined content revision across the active client file tree. */
  revision: string;
  /** Independent content revision of JS/ESM/non-CSS files (for module URL path). */
  moduleRevision: string;
  /** Independent content revision of CSS files (for zero-reload CSS-only swaps). */
  styleRevision: string;
  /** Real renderer-reported activation and error states for semantic verification. */
  reports: ClientExtensionStoredReport[];
  error?: string;
}

export interface ClientExtensionListResponse {
  serverInstanceId: string;
  seq: number;
  devRootDir: string;
  extensions: ClientExtensionView[];
}

export interface ClientExtensionTicketResponse {
  id: string;
  source: ClientExtensionSource;
  ticket: string;
  revision: string;
  moduleRevision: string;
  styleRevision: string;
  entryUrl: string;
  styleUrl?: string;
  expiresAt: string;
}

export type ClientExtensionEvent =
  | { type: 'session-updated'; serverInstanceId:string; seq:number; sessionId:string; title:string }
  | { type: 'notification'; serverInstanceId: string; seq: number; message: string }
  | {
      type: 'snapshot';
      serverInstanceId: string;
      seq: number;
      extensions: ClientExtensionView[];
    }
  | {
      type: 'changed';
      serverInstanceId: string;
      seq: number;
      id: string;
      extension: ClientExtensionView;
    }
  | {
      type: 'disabled';
      serverInstanceId: string;
      seq: number;
      id: string;
    }
  | {
      type: 'removed';
      serverInstanceId: string;
      seq: number;
      id: string;
    };

export type ClientExtensionMediaRef =
  | { kind: 'desktop-file'; path: string }
  | { kind: 'server-asset'; path: string }
  | { kind: 'library-item'; path: string };

export interface ClientExtensionHostCapabilities {
  runtimeKind: 'local' | 'cloud';
  isDesktop: boolean;
  canPickLocalFile: boolean;
  canPickLocalDirectory: boolean;
  canOpenLocalPath: boolean;
  canUploadMedia: boolean;
}
