/**
 * Browser-safe shared API contract primitives.
 * IMPORTANT: Never import any `node:*` modules inside `packages/protocol/src/api/*`.
 */

export type WorkbenchRuntimeMode = 'desktop' | 'cloud';

export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: Record<string, unknown>;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  nextCursor?: string | null;
  hasMore: boolean;
}

export interface ContractEnvelope<T> {
  ok: boolean;
  data: T;
  timestamp: string;
}
