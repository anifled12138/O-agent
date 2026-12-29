import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';
import {
  DEFAULT_PERMISSION_PROFILE, isPermissionProfile, newId,
  type CapabilityContract, type PermissionProfile,
} from '@harness/protocol';

export type { PermissionProfile };

// Scheduled work, including nested agent calls, has no interactive approver.
export const cronContext = new AsyncLocalStorage<boolean>();

export function normalizePermissionProfile(raw: unknown): PermissionProfile {
  if (raw === 'readonly') return 'ask_every_time';
  return isPermissionProfile(raw) ? raw : DEFAULT_PERMISSION_PROFILE;
}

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

// Compatibility for callers without a mounted contract. A supplied effect always wins.
const legacyEffects: Readonly<Record<string, CapabilityContract['effectClass']>> = {
  list_files: 'read_only', read_file: 'read_only', grep_search: 'read_only', glob_files: 'read_only',
  read_background_output: 'read_only', update_plan: 'read_only', ask_user: 'read_only',
  spawn_subagent: 'read_only', message_subagent: 'read_only', inspect_tool: 'read_only',
  render_ui: 'read_only', list_presets: 'read_only', schedule_timer: 'read_only',
  set_acceptance_contract: 'read_only', git_status: 'read_only',
  write_file: 'compensatable', edit_file: 'compensatable', fs_write: 'compensatable',
  save_skill: 'compensatable', manage_task: 'compensatable',
};

const sensitiveFile = /(?:^|[\\/\s"'<>:=])(?:\.master\.key|harness\.db(?:-wal|-shm)?)(?:$|[\\/\s"'<>:;|&])/i;
const destructiveSql = /\b(?:drop\s+(?:database|table)|truncate\s+table)\b/i;
const remoteScript = /\b(?:curl|wget|iwr|invoke-webrequest|irm|invoke-restmethod)(?:\.exe)?\b[^;\n]*\|\s*(?:sudo\s+)?(?:\/\S+\/)?(?:sh|bash|zsh|dash|iex|invoke-expression|pwsh|powershell)\b/i;

function destructiveDelete(part: string): boolean {
  if (/\b(?:del|erase|rd|rmdir)(?:\.exe)?\s/.test(part) && /\/[sq]\b/.test(part)) return true;
  const match = /(?:^|[\s/\\(])(?:rm|rmdir|remove-item|ri|del|erase|rd)(?:\.exe)?\s+(.+)/.exec(part);
  if (!match) return false;
  const args = match[1].split(/\s+/);
  const recursiveOrForced = args.some(arg => /^(?:-[a-z]*[rf][a-z]*|--recursive|--force)$/.test(arg));
  return recursiveOrForced && args.some(arg =>
    /(?:^|[\\/])\.(?:git|ssh)(?:[\\/]|$)/.test(arg) || /[*?]/.test(arg) || /^(?:[a-z]:)?[\\/]/.test(arg) || /^\.[\\/]?$/.test(arg) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(arg) ||
    /^(?:~\w*|\$(?:env:)?(?:home|userprofile|systemroot|windir)|%(?:userprofile|systemroot|windir)%)(?:[\\/]|$)/.test(arg));
}

/** Detect destructive shell operations on Windows and POSIX, including chained commands. */
export function isHighRiskCommand(command: string): boolean {
  const text = command.replace(/\\\r?\n/g, '').replace(/["']/g, '').toLowerCase();
  if (sensitiveFile.test(text) || destructiveSql.test(text) || remoteScript.test(text)) return true;

  return text.split(/[;&|\n]/).some(part => {
    if (destructiveDelete(part)) return true;
    if (/(?:^|[\s/\\(])(?:mkfs(?:\.\w+)?|shutdown|reboot|halt|poweroff|bcdedit)(?:\.exe)?(?:\s|$)/.test(part) ||
        /(?:^\s*|[\\/])format(?:\.exe)?(?:\s|$)|\bformat(?:\.exe)?\s+[a-z]:/.test(part) ||
        /\b(?:dd(?:\.exe)?\s+.*?\bif\s*=|reg(?:\.exe)?\s+delete\b)/.test(part)) return true;
    if (!/\bgit(?:\.exe)?\s/.test(part)) return false;
    return /\bpush\b.*\s(?:--force(?:-with-lease)?\b|-[a-z]*f[a-z]*\b|\+\S+:)/.test(part) ||
      /\breset\b.*\s--hard\b/.test(part) || /\bclean\b.*\s(?:--force\b|-[a-z]*f[a-z]*\b)/.test(part);
  });
}

// A relative traversal stays forbidden even when normalization would cancel it.
// For absolute paths require an authoritative workspace root on the same platform.
function workspacePath(value: string, root?: string): string | undefined {
  if (/(^|[\\/])\.\.([\\/]|$)|\0/.test(value)) return undefined;
  if (!/^[\\/]|^[A-Za-z]:/.test(value)) return value;
  if (!root || !path.isAbsolute(value)) return undefined;
  const rel = path.relative(root, value);
  return path.isAbsolute(rel) || /^(?:\.\.)(?:[\\/]|$)/.test(rel) ? undefined : rel;
}

// Ordinary absolute paths can be reviewed. Relative traversal remains forbidden.
function operandPolicy(command: string, root?: string): PolicyDecision {
  const words = command.replace(/["']/g, '').replace(/^\s*cmd(?:\.exe)?(?:\s+\/[cdks])+\s+/i, '')
    .split(/[\s;|&<>=]+/);
  let decision: PolicyDecision = 'allow';
  for (const word of words) {
    if (/^https?:\/\//i.test(word) || workspacePath(word, root) !== undefined) continue;
    if (/(^|[\\/])\.\.([\\/]|$)/.test(word) || !/^(?:[a-z]:)?[\\/]/i.test(word)) return 'deny';
    decision = 'ask';
  }
  return decision;
}

function toolPaths(tool: string, args: Record<string, unknown>): string[] {
  const paths = [args.path, args.relPath, args.filePath, args.cwd, args.root, args.targetPath,
    ...(Array.isArray(args.paths) ? args.paths : [])]
    .filter((item): item is string => typeof item === 'string');
  if (tool === 'apply_patch' && typeof args.patch === 'string') {
    for (const header of args.patch.matchAll(/^(?:---|\+\+\+) ([^\t\r\n]+)/gm)) {
      if (header[1] !== '/dev/null') paths.push(header[1].replace(/^[ab]\//, ''));
    }
  }
  if (args.files && typeof args.files === 'object' && !Array.isArray(args.files)) paths.push(...Object.keys(args.files));
  if (args.permissions && typeof args.permissions === 'object') {
    const permissions = args.permissions as Record<string, unknown>;
    for (const list of [permissions.fsReadPaths, permissions.fsWritePaths]) {
      if (Array.isArray(list)) paths.push(...list.filter((p): p is string => typeof p === 'string'));
    }
  }
  return paths;
}

function workspaceAllowed(tool: string, args: Record<string, unknown>, tier: string | undefined, effect: string) {
  switch (tool) {
    case 'run_command': return args.command === 'git status';
    case 'run_preset': return true;
    case 'create_tool': return (args.tier ?? 'L1_FRAGMENT') === 'L1_FRAGMENT';
    case 'update_tool':
    case 'promote_tool': return tier === 'L1_FRAGMENT' && !args.permissions;
    case 'create_ui_plugin_bundle':
    case 'update_ui_plugin_ui': return false;
    default: return effect === 'compensatable';
  }
}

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
    workspaceDir?: string;
  } = {},
): { decision: PolicyDecision; requiresApproval: boolean; reason: string } {
  const source = cronContext.getStore() && options.source !== 'subagent' ? 'cron' : options.source ?? 'agent';
  const command = String(args.command ?? '');
  const paths = toolPaths(toolName, args);
  const normalize = (p: string) => {
    const value = path.posix.normalize(p.replaceAll('\\', '/'));
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const relative = paths.map(file => workspacePath(file, options.workspaceDir));
  const files = relative.filter((file): file is string => file !== undefined).map(normalize);
  const matchesPrefix = (prefix: string) => {
    const dir = normalize(prefix);
    return files.some(file => file === dir || file.startsWith(dir + '/'));
  };
  const targetTier = toolName === 'create_tool' ? args.tier ?? 'L1_FRAGMENT' : existingToolTier;
  const external = options.external || targetTier === 'L3_RELEASE';
  const effect = options.effect ?? (external ? 'irreversible' : legacyEffects[toolName] ?? 'unknown');
  const read = !external && effect === 'read_only';
  const rules = (options.rules ?? []).filter(
    (r) =>
      (!r.tool || r.tool === toolName) &&
      (!r.effect || r.effect === effect) &&
      (!r.source || r.source === source) &&
      (r.command === undefined || r.command === command) &&
      (!r.pathPrefix || matchesPrefix(r.pathPrefix)),
  );
  const match = (d: PolicyDecision) => rules.some((r) => r.decision === d);
  const commandRisk = isHighRiskCommand(command);
  const operand = commandRisk ? 'allow' : operandPolicy(command, options.workspaceDir);
  const touchesSensitive = paths.some(file => sensitiveFile.test(file));
  const outsidePath = relative.includes(undefined);
  const highRisk = commandRisk ||
    (typeof args.sql === 'string' && destructiveSql.test(args.sql)) ||
    (typeof args.query === 'string' && destructiveSql.test(args.query)) ||
    (toolName === 'manage_task' && typeof args.input === 'string' && isHighRiskCommand(args.input)) ||
    touchesSensitive;
  const fullAutoAgent = profile === 'full_auto' && source === 'agent';
  const hasNullByte = command.includes('\0') || paths.some(file => file.includes('\0'));
  const externalRead = toolName === 'web_fetch' || toolName === 'web_search';
  let decision: PolicyDecision = 'ask';
  if (
    match('deny') ||
    hasNullByte ||
    (source === 'subagent' && !read) ||
    (source !== 'agent' && (outsidePath || operand !== 'allow'))
  ) {
    decision = 'deny';
  } else if (highRisk || match('ask')) {
    decision = 'ask';
  } else if (read && !(profile === 'ask_every_time' && externalRead)) {
    // Interactive read-only tools (read_file, list_files, grep_search, glob_files) work across directories without a jail.
    decision = 'allow';
  } else if (fullAutoAgent) {
    decision = 'allow';
  } else if (outsidePath || operand !== 'allow') {
    decision = 'ask';
  } else if (
    profile === 'workspace_auto' &&
    (match('allow') || (!external && workspaceAllowed(toolName, args, existingToolTier, effect)))
  ) {
    decision = 'allow';
  }
  if (source !== 'agent' && decision === 'ask') decision = 'deny';
  return {
    decision,
    requiresApproval: decision !== 'allow',
    reason: [
      decision,
      source,
      toolName,
      highRisk ? '高危操作' : (!fullAutoAgent && (outsidePath || operand !== 'allow')) ? '工作区外路径' : targetTier ?? effect,
    ].join(' '),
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
    if (toolPaths(tool.name, input).some(file => workspacePath(file, params.workspaceDir) === undefined)) return false;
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
      workspaceDir: params.workspaceDir,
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
