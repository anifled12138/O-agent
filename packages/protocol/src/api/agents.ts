/**
 * Track 3 (Writable Multi-Agent Subagents + Reasoning Effort) <-> Track 1 (Frontend) API contract.
 */

export type SubagentMode = 'read_only' | 'writable_worktree';

export type ReasoningStage = 'plan' | 'implement' | 'debug' | 'verify' | 'trivial';

export interface ReasoningStageDecision {
  stage: ReasoningStage;
  effort: string;
  reason: string;
  modelId: string;
  autoSelected: boolean;
}

export interface SubagentRoleProfile {
  id: string;
  name: string;
  description: string;
  mode: SubagentMode;
  systemPrompt: string;
  allowedTools: string[];
  providerId?: string | null;
  modelId?: string | null;
  defaultEffort?: string | null;
  maxSteps: number;
  timeoutMs: number;
  builtIn?: boolean;
  updatedAt: string;
}

export interface SubagentTaskView {
  id: string;
  sessionId: string;
  roleId?: string;
  roleName: string;
  mode: SubagentMode;
  status: 'queued' | 'running' | 'completed' | 'budget_exhausted' | 'failed' | 'cancelled';
  prompt: string;
  worktreePath?: string;
  branchName?: string;
  modelUsed?: string;
  steps: number;
  toolCalls: number;
  summary?: string;
  error?: string;
  changedFiles?: string[];
  startedAt: string;
  finishedAt?: string;
}
