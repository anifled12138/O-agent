export * from './permissions.js';

export type CapabilityTier = 'BUILTIN' | 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE';

export type CapabilityExposure = 'core' | 'deferred';

export type CapabilityRuntimeScope = 'portable' | 'local-only' | 'cloud-only';

export type EffectClass =
  | 'read_only'
  | 'idempotent'
  | 'compensatable'
  | 'irreversible';

export type CapabilityStatus =
  | 'draft'
  | 'verified'
  | 'pending_approval'
  | 'active'
  | 'draining'
  | 'superseded'
  | 'revoked';

export interface JsonSchema {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: Array<string | number | boolean>;
  additionalProperties?: boolean;
}

export interface PermissionManifest {
  /** Narrow host operations; declaration alone never grants execution authority. */
  hostBridges?: Array<'web_fetch'>;
  fsReadPaths: string[];
  fsWritePaths: string[];
  netHttpsHosts: string[];
  secretNames: string[];
  trustedCommands: string[];
  maxMemoryMb: number;
  timeoutMs: number;
}

export interface CapabilityContract {
  id: string;
  name: string;
  version: string;
  tier: CapabilityTier;
  exposure?: CapabilityExposure;
  digest: string;
  runtimeScope: CapabilityRuntimeScope;
  effectClass: EffectClass;
  description: string;
  tags: string[];
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  permissions: PermissionManifest;
  status: CapabilityStatus;
  sourceCode?: string;
  evidenceCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceSample {
  id: string;
  capabilityId: string;
  input: Record<string, unknown>;
  expectedOutputDigest: string;
  expectedOutputPreview: unknown;
  isHoldout: boolean;
  durationMs: number;
  sourceTaskId: string;
  recordedAt: string;
}

export interface ReplayVerificationReport {
  capabilityId: string;
  candidateDigest: string;
  totalSamples: number;
  passedSamples: number;
  holdoutTotal: number;
  holdoutPassed: number;
  consistencyRate: number;
  passed: boolean;
  failures: Array<{
    sampleId: string;
    reason: string;
  }>;
  verifiedAt: string;
}

export interface StaticAuditIssue {
  severity: 'error' | 'warning';
  rule: string;
  message: string;
  line?: number;
}

export interface StaticAuditReport {
  passed: boolean;
  issues: StaticAuditIssue[];
  scannedAt: string;
}

export interface HotSwapRecord {
  id: string;
  capabilityId: string;
  fromDigest: string | null;
  toDigest: string;
  fromEpoch: number;
  toEpoch: number;
  phase: 'prepare' | 'validate' | 'commit' | 'drain' | 'completed' | 'rolled_back';
  commitLatencyMs: number;
  activeLeasesDrained: number;
  timestamp: string;
  error?: string;
}

export interface RegistryEpochSnapshot {
  epoch: number;
  activeLeaseCount: number;
  capabilityDigests: Record<string, string>;
  updatedAt: string;
}
