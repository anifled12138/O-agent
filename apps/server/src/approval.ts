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

const DANGEROUS_COMMAND_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(rm\s+-rf|rmdir|Remove-Item\s+.*-Recurse|del\s+\/[sqf])/i, reason: '包含递归删除文件命令' },
  { pattern: /\bgit\s+(push|reset\s+--hard|clean\s+-fd|rebase)/i, reason: '包含远程推送或破坏性 Git 操作' },
  { pattern: /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|ssh|scp)\b/i, reason: '包含外部网络请求或远程连接命令' },
  { pattern: /\b(sudo|chmod|chown|mkfs|shutdown|reboot|Stop-Process|taskkill|reg\s+delete)\b/i, reason: '包含系统级敏感操作命令' },
  { pattern: /\bnpm\s+(publish|unpublish)\b/i, reason: '包含包发布操作' },
];

const READ_ONLY_TOOLS = new Set([
  'list_files',
  'read_file',
  'grep_search',
  'glob_files',
  'read_background_output',
  'update_plan',
  'ask_user',
  'spawn_subagent',
]);

/**
 * Evaluates whether a tool call requires explicit user approval under the session's permission profile.
 */
export function evaluateToolApproval(
  profile: PermissionProfile,
  toolName: string,
  args: Record<string, unknown>,
): { requiresApproval: boolean; reason?: string } {
  if (READ_ONLY_TOOLS.has(toolName)) {
    return { requiresApproval: false };
  }

  if (profile === 'readonly') {
    return {
      requiresApproval: true,
      reason: `当前为「只读安全」模式，调用 ${toolName} 需要你确认`,
    };
  }

  if (profile === 'ask_every_time') {
    return {
      requiresApproval: true,
      reason: `当前为「每次确认」模式，调用 ${toolName} 前需要你批准`,
    };
  }

  // workspace_auto: auto-allow local file edits/tools, gate dangerous/external shell commands
  if (toolName === 'run_command' || toolName === 'start_background_command') {
    const cmd = String(args.command ?? '');
    for (const rule of DANGEROUS_COMMAND_PATTERNS) {
      if (rule.pattern.test(cmd)) {
        return { requiresApproval: true, reason: rule.reason };
      }
    }
  }

  return { requiresApproval: false };
}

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

  request(
    params: Omit<PendingApproval, 'id' | 'createdAt'>,
    signal: AbortSignal,
  ): { approval: PendingApproval; promise: Promise<ApprovalDecision> } {
    const approval: PendingApproval = {
      ...params,
      id: newId('appr'),
      createdAt: new Date().toISOString(),
    };

    const promise = new Promise<ApprovalDecision>((resolve) => {
      const onAbort = () => {
        if (this.pending.delete(approval.id)) {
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
          resolve(decision);
        },
      });
    });

    return { approval, promise };
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry) return false;
    entry.resolve(decision);
    return true;
  }

  listBySession(sessionId: string): PendingApproval[] {
    return Array.from(this.pending.values())
      .map((v) => v.info)
      .filter((a) => a.sessionId === sessionId);
  }
}
