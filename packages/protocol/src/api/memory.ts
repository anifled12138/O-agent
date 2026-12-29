/**
 * Track 5 (Long-Term Memory + Automatic Evolution Inbox) <-> Track 1 (Frontend) API contract.
 */

export type MemoryScope = 'user' | 'project' | 'workspace' | 'session';
export type MemoryCardKind = 'fact' | 'decision' | 'pitfall' | 'sop' | 'preference';
export type MemoryLifecycleStatus = 'candidate' | 'active' | 'archived';

export interface MemoryCard {
  id: string;
  kind: MemoryCardKind;
  scope: MemoryScope;
  projectId?: string;
  workspaceId?: string;
  sessionId?: string | null;
  subject: string;
  predicate: string;
  title: string;
  content: string;
  summary: string;
  pinned: boolean;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  invalidatedAt?: string;
  supersededBy?: string;
  status: MemoryLifecycleStatus;
  confidence: number;
  tags: string[];
  sourceSessionId?: string;
  sourceRunId?: string;
  sourceCommit?: string;
  retrievedCount: number;
  usedCount: number;
  verifiedSuccessCount: number;
  counterexamples: number;
}

export interface MemoryLink {
  fromId: string;
  toId: string;
  relation: 'supersedes' | 'related' | 'derived_from' | 'contradicts';
  createdAt: string;
}

export interface RecallMemoryRequest {
  query: string;
  mode?: 'search' | 'read' | 'history';
  ids?: string[];
  asOf?: string;
  limit?: number;
  scope?: MemoryScope;
}

export type MemoryIndexItem = Pick<MemoryCard, 'id' | 'kind' | 'title' | 'subject'> & { score: number };
export type MemoryDetail = MemoryCard & { links: MemoryLink[] };
export type RecallMemoryResult = { zeroRecall: boolean; totalMatched: number } & (
  | { mode: 'search'; items: MemoryIndexItem[] }
  | { mode: 'read' | 'history'; items: MemoryDetail[] }
);

export interface MemoryRecord extends Partial<MemoryCard> {
  id: string;
  scope: MemoryScope;
  workspaceHash?: string | null;
  sessionId?: string | null;
  title: string;
  content: string;
  tags: string[];
  enabled: boolean;
  source: 'manual' | 'auto_distilled';
  confidence: number;
  hits: number;
  createdAt: string;
  updatedAt: string;
}

export type EvolutionInboxKind = 'memory' | 'wiki_note' | 'preset_script' | 'immunity_card';

export interface EvolutionInboxItem {
  id: string;
  kind: EvolutionInboxKind;
  workspaceHash: string;
  sourceSessionId?: string;
  sourceRunId?: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  confidence: number;
  estimatedTokenSavings?: number;
  status: 'pending' | 'accepted' | 'dismissed';
  createdAt: string;
  resolvedAt?: string;
}

export interface EvolutionInboxDecision {
  action: 'accept' | 'dismiss';
  editedTitle?: string;
  editedContent?: string;
}
