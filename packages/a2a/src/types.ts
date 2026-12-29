import type { A2ATaskState, A2ATaskSummary, RunStatus } from '@harness/protocol';

const states: Record<RunStatus, A2ATaskState> = {
  created: 'submitted', queued: 'submitted', running: 'working', verifying: 'working',
  waiting_approval: 'input-required', waiting_user: 'input-required', paused: 'input-required',
  completed: 'completed', cancelled: 'canceled', interrupted: 'failed', failed: 'failed',
  needs_reconciliation: 'failed', budget_exhausted: 'failed',
};
export const taskState = (status: RunStatus) => states[status];
export const terminal = (state: A2ATaskState) => ['completed', 'failed', 'canceled'].includes(state);
export const boundary = (state: A2ATaskState) => terminal(state) || state === 'input-required';

export function promptText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 64000) throw new Error('Invalid prompt');
  return value.trim();
}

export function isTaskState(value: unknown): value is A2ATaskState {
  return Object.values(states).some(state => value === state);
}

export type Part = { kind: 'text'; text: string } | { kind: 'data'; data: Record<string, unknown> };
export interface Artifact {
  artifactId: string;
  name?: string;
  parts: Part[];
}

export interface RemoteUpdate extends Pick<A2ATaskSummary, 'state' | 'outputSummary' | 'error'> {
  remoteId: string;
  remoteContextId?: string;
  artifacts?: Artifact[];
}

export type TaskEvent =
  | { kind: 'status-update'; taskId: string; contextId: string; final: boolean;
      status: { state: A2ATaskState; timestamp?: string; message?: { parts: Part[] } } }
  | { kind: 'artifact-update'; taskId: string; contextId: string; artifact: Artifact; append: boolean; lastChunk: boolean };
