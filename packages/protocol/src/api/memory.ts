/**
 * Track 5 (Long-Term Memory + Automatic Evolution Inbox) <-> Track 1 (Frontend) API contract.
 */

export type MemoryScope = 'user' | 'project' | 'session';

export interface MemoryRecord {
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
