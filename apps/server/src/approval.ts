import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';
import type { CapabilityContract } from '@harness/protocol';
import { newId } from '@harness/protocol';

export type PermissionProfile = 'readonly' | 'workspace_auto' | 'ask_every_time';

export type ApprovalDecision = 'allow' | 'allow_auto' | 'deny';

export interface PendingApproval {
  id: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
  createdAt: string;
}

const READ_ONLY_TOOLS = new Set([
  'list_files',
  'read_file',
  'grep_search',
  'glob_files',
  'read_background_output',
  'update_plan',
  'ask_user',
  'spawn_subagent',
  'message_subagent',
  'inspect_tool',
  'render_ui',
  'list_presets',
  'schedule_timer',
  'set_acceptance_contract',
]);

export type PolicyDecision = 'allow' | 'ask' | 'deny';
export interface PolicyRule {
  decision: PolicyDecision;
  tool?: string;
  pathPrefix?: string;
  command?: string;
  effect?: string;
  source?: 'agent' | 'cron' | 'subagent';
}

export function evaluateToolApproval(
  profile: PermissionProfile,
  toolName: string,
  args: Record<string, unknown>,
  existingToolTier?: string,
  options: {
    rules?: readonly PolicyRule[];
    effect?: string;
    source?: PolicyRule['source'];
    external?: boolean;
  } = {},
): { decision: PolicyDecision; requiresApproval: boolean; reason: string } {
  const source = options.source ?? 'agent';
  const command = String(args.command ?? '');
  const rawPath = String(args.path ?? '').replaceAll('\\', '/');
  const normalize = (p: string) => {
    const value = path.posix.normalize(p.replaceAll('\\', '/'));
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const file = normalize(rawPath);
  const external = options.external || existingToolTier === 'L3_RELEASE';
  const read = !external && READ_ONLY_TOOLS.has(toolName);
  const effect = options.effect ?? (read ? 'read_only' : external ? 'irreversible' : 'unknown');
  const rules = (options.rules ?? []).filter(
    (r) =>
      (!r.tool || r.tool === toolName) &&
      (!r.effect || r.effect === effect) &&
      (!r.source || r.source === source) &&
      (r.command === undefined || r.command === command) &&
      (!r.pathPrefix || file === normalize(r.pathPrefix) || file.startsWith(normalize(r.pathPrefix) + '/')),
  );
  const match = (d: PolicyDecision) => rules.some((r) => r.decision === d);
  let decision: PolicyDecision = 'ask';
  if (
    match('deny') ||
    /(^|\/)\.\.(\/|$)|^\/|^[A-Za-z]:|\0/.test(rawPath) ||
    ((profile === 'readonly' || source === 'subagent') && (!read || effect !== 'read_only'))
  ) {
    decision = 'deny';
  } else if (match('ask')) decision = 'ask';
  else if (read && effect === 'read_only') decision = 'allow';
  else if (profile === 'workspace_auto') {
    if (match('allow')) decision = 'allow';
    else if (
      !external &&
      effect !== 'irreversible' &&
      (['write_file', 'edit_file', 'fs_write', 'save_skill', 'manage_task', 'run_preset'].includes(toolName) ||
        (toolName === 'run_command' && command === 'git status') ||
        (toolName === 'create_tool' && args.tier !== 'L3_RELEASE') ||
        (toolName === 'update_tool' && !args.permissions && existingToolTier === 'L1_FRAGMENT') ||
        (toolName === 'promote_tool' && existingToolTier === 'L1_FRAGMENT' && !args.permissions))
    )
      decision = 'allow';
  }
  if (source !== 'agent' && decision === 'ask') decision = 'deny';
  return {
    decision,
    requiresApproval: decision !== 'allow',
    reason: [decision, source, toolName, existingToolTier ?? args.tier ?? effect].join(' '),
  };
}

/** Pass this adapter to TurnLease.invoke or DagRunOptions.authorize. */
export function policyAuthorizer(params: {
  profile: PermissionProfile;
  source: NonNullable<PolicyRule['source']>;
  workspaceDir: string;
  rules: readonly PolicyRule[];
  ask?: (tool: CapabilityContract, input: Record<string, unknown>) => Promise<boolean>;
}) {
  return async (tool: CapabilityContract, input: Record<string, unknown>) => {
    const args = { ...input };
    if (typeof args.path === 'string') {
      const resolved = await safeResolveReal(params.workspaceDir, args.path);
      args.path = path
        .relative(await safeResolveReal(params.workspaceDir, '.'), resolved)
        .split(path.sep)
        .join('/');
    }
    const result = evaluateToolApproval(params.profile, tool.name, args, tool.tier, {
      source: params.source,
      effect: tool.effectClass,
      rules: params.rules,
      external: tool.tags.includes('mcp') || tool.tier === 'L3_RELEASE',
    });
    if (result.decision === 'ask') return params.ask ? params.ask(tool, args) : false;
    return result.decision === 'allow';
  };
}

export type ApprovalBrokerEvent =
  | { type: 'requested'; approval: PendingApproval }
  | { type: 'resolved'; approval: PendingApproval; decision: ApprovalDecision };

/**
 * Real-time in-flight Approval Broker for interactive tool confirmation.
 */
export class ApprovalBroker {
  private readonly pending = new Map<
    string,
    {
      info: PendingApproval;
      resolve: (decision: ApprovalDecision) => void;
    }
  >();
  private readonly listeners = new Set<(event: ApprovalBrokerEvent) => void>();

  subscribe(listener: (event: ApprovalBrokerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(event: ApprovalBrokerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Non-blocking observer isolation
      }
    }
  }

  request(
    params: Omit<PendingApproval, 'id' | 'createdAt'>,
    signal: AbortSignal,
  ): { approval: PendingApproval; promise: Promise<ApprovalDecision> } {
    const approval: PendingApproval = {
      ...params,
      id: newId('appr'),
      createdAt: new Date().toISOString(),
    };

    if (params.reason.startsWith('deny ')) return { approval, promise: Promise.resolve('deny') };
    const promise = new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => {
        if (this.pending.delete(approval.id)) {
          this.notify({ type: 'resolved', approval, decision: 'deny' });
          resolve('deny');
        }
      };
      if (signal.aborted) {
        resolve('deny');
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(approval.id, {
        info: approval,
        resolve: (decision) => {
          signal.removeEventListener('abort', onAbort);
          this.pending.delete(approval.id);
          this.notify({ type: 'resolved', approval, decision });
          resolve(decision);
        },
      });
      this.notify({ type: 'requested', approval });
    });

    return { approval, promise };
  }

  resolve(approvalId: string, decision: ApprovalDecision, expectedSessionId?: string): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) return false;
    if (expectedSessionId && entry.info.sessionId !== expectedSessionId) return false;
    entry.resolve(decision);
    return true;
  }

  get(approvalId: string): PendingApproval | undefined {
    return this.pending.get(approvalId)?.info;
  }

  listAll(): PendingApproval[] {
    return Array.from(this.pending.values()).map((v) => v.info);
  }

  listBySession(sessionId: string): PendingApproval[] {
    return Array.from(this.pending.values())
      .map((v) => v.info)
      .filter((a) => a.sessionId === sessionId);
  }
}
