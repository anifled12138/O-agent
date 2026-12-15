export interface RuntimeNodeInfo {
  nodeId: string;
  name: string;
  kind: 'cloud' | 'local';
  os: string;
  arch: string;
  status: 'online' | 'offline' | 'busy';
  workspaceRoot: string;
  activeTaskIds: string[];
  capabilityEpoch: number;
  lastHeartbeatAt: string;
}

export interface DAGNode {
  id: string;
  logicalId: string;
  revision: number;
  title: string;
  goal: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  effectClass: 'read_only' | 'idempotent' | 'compensatable' | 'irreversible';
  status: string;
  output?: Record<string, unknown>;
  outputDigest?: string;
  checkpointId?: string;
  failureClass?: string;
  failureReason?: string;
  supersededBy?: string;
  branchId: string;
}

export interface DAGEdge {
  from: string;
  to: string;
  kind: 'data' | 'control' | 'verification';
}

export interface EffectRecord {
  id: string;
  nodeId: string;
  toolCallId: string;
  toolName: string;
  effectClass: 'read_only' | 'idempotent' | 'compensatable' | 'irreversible';
  summary: string;
  status: string;
  createdAt: string;
}

export interface NodeCheckpoint {
  id: string;
  nodeId: string;
  workspaceTreeHash: string;
  artifactRefs: string[];
  capabilityEpoch: number;
  createdAt: string;
}

export interface DAGGraph {
  id: string;
  taskId: string;
  title: string;
  rootGoal: string;
  branchId: string;
  nodes: Record<string, DAGNode>;
  edges: DAGEdge[];
  checkpoints: Record<string, NodeCheckpoint>;
  effects: EffectRecord[];
  compiledFromWikiId?: string;
  capabilityEpoch: number;
  status: string;
  updatedAt: string;
}

export interface TaskRecord {
  id: string;
  logicalTaskId: string;
  segmentIndex: number;
  title: string;
  rootGoal: string;
  executionNodeId: string;
  status: string;
  dag: DAGGraph;
  workspaceDir: string;
  createdAt: string;
  updatedAt: string;
}

export interface CapabilityContract {
  id: string;
  name: string;
  version: string;
  tier: 'BUILTIN' | 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE';
  digest: string;
  runtimeScope: 'portable' | 'local-only' | 'cloud-only';
  effectClass: string;
  description: string;
  tags: string[];
  status: string;
  evidenceCount: number;
  sourceCode?: string;
  permissions: {
    fsReadPaths: string[];
    fsWritePaths: string[];
    netHttpsHosts: string[];
    secretNames: string[];
    maxMemoryMb: number;
    timeoutMs: number;
  };
}

export interface HotSwapRecord {
  id: string;
  capabilityId: string;
  fromDigest: string | null;
  toDigest: string;
  fromEpoch: number;
  toEpoch: number;
  phase: string;
  commitLatencyMs: number;
  activeLeasesDrained: number;
  timestamp: string;
}

export interface WikiEntry {
  id: string;
  slug: string;
  title: string;
  domain: string;
  intentTags: string[];
  envConstraints: { os?: string[]; runtimeKind?: string[]; requiredCapabilities?: string[] };
  preconditions: string[];
  sopSteps: Array<{ order: number; title: string; goal: string; recommendedCapability?: string; effectClass: string; dependsOnOrders: number[] }>;
  antiPatterns: Array<{ id: string; trigger: string; recoveryAction: string; defenseAssertion: string }>;
  evidenceRefs: Array<{ taskId: string; outcome: string; recordedAt: string }>;
  confidence: number;
  status: 'candidate' | 'stable' | 'deprecated';
  version: number;
  branchName: string;
  gitCommit?: string;
  updatedAt: string;
}

export interface EvalReport {
  id: string;
  title: string;
  baselineGenerationId: string;
  candidateGenerationId: string;
  status: string;
  summary?: {
    baselinePassRate: number;
    candidatePassRate: number;
    passRateDelta: number;
    bootstrapCi95: [number, number];
    tokenReductionRatio: number;
    pairedRegressions: number;
    recommendation: 'promote' | 'reject' | 'inconclusive';
  };
  createdAt: string;
}

export interface HealthInfo {
  ok: boolean;
  runtime: RuntimeNodeInfo;
  epochSnapshot: { epoch: number; activeLeaseCount: number };
  memoryMb: { rss: number; heapUsed: number };
  connectedLocalNodes: number;
  authRequired: boolean;
}

export interface ProviderItem {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  model: string;
  contextWindow: number;
  hasApiKey: boolean;
  isDefault: boolean;
}

let authToken = localStorage.getItem('harness_v2_token') ?? '';

export function setAuthToken(token: string) {
  authToken = token;
  localStorage.setItem('harness_v2_token', token);
}

export function getAuthToken() {
  return authToken;
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const res = await fetch(path, { ...init, headers });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  return data;
}
