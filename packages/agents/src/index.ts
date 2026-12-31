import type {
  SubagentMode,
  SubagentTaskView,
} from '@harness/protocol';

export const AGENTS_PACKAGE_VERSION = '2.0.0';

/**
 * Subagent orchestration contract owned by Track 3.
 * Registered into kernel ServiceRegistry as `agents.runner`.
 */
export interface SubagentLaunchInput {
  sessionId: string;
  workspaceDir: string;
  roleId?: string;
  roleName?: string;
  mode: SubagentMode;
  prompt: string;
  providerId?: string;
  modelId?: string;
  maxTokens?: number;
  maxSteps?: number;
  timeoutMs?: number;
}

export interface SubagentOrchestratorService {
  listRoles(): import('./roles.js').Role[];
  listTasks(sessionId: string): SubagentTaskView[];
  cancelTask(sessionId: string, taskId: string): boolean;
  launch(input: SubagentLaunchInput): Promise<SubagentTaskView>;
}
export * from './roles.js';
export * from './routing.js';
export * from './runner.js';
export * from './worktree.js';
export * from './fanout.js';
