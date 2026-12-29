import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { safeResolveReal } from '@harness/kernel';
import {
  DEFAULT_PERMISSION_PROFILE, isPermissionProfile, newId,
  type ApprovalPolicyOptions, type CapabilityContract, type PermissionProfile,
} from '@harness/protocol';

export type { PermissionProfile };

// Scheduled work, including nested agent calls, has no interactive approver.
export const cronContext = new AsyncLocalStorage<boolean>();

// Keep each server's settings scoped to its request and any detached turns it starts.
// Read at decision time so a change also applies to the next call of a running turn.
type ApprovalSettings = () => ApprovalPolicyOptions;
export const approvalContext = new AsyncLocalStorage<ApprovalSettings>();

// CLI and background follow-ups also enter the runtime without an HTTP request.
// Bind their store to the effective arguments without adding fields to the tool's input.
const callSettings = new WeakMap<object, ApprovalSettings>();
export function bindApprovalSettings(args: Record<string, unknown>, settings: ApprovalSettings) {
  const bound = { ...args };
  callSettings.set(bound, settings);
  return bound;
}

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

// Literal vault references are a confirmation hint. Shell isolation belongs to the OS sandbox.
const vaultName = String.raw`(?:\.master\.key|harness\.db(?:-wal|-shm)?)`;
const vaultPath = new RegExp(String.raw`(?:^|[\\/])${vaultName}$`, 'i');
const vaultReference = new RegExp(String.raw`(?:^|[\\/\s"'<>:;|&=(),])${vaultName}(?=$|[\s"'<>:;|&(),])`, 'i');
const externalTools = new Set([
  'web_fetch', 'web_search', 'browser_control', 'create_ui_plugin_bundle', 'update_ui_plugin_ui',
]);

// Only structured file arguments have workspace semantics.
function workspacePath(value: string, root?: string): string | undefined {
  if (/(^|[\\/])\.\.([\\/]|$)|\0/.test(value)) return undefined;
  if (!/^[\\/]|^[A-Za-z]:/.test(value)) return value;
  if (!root || !path.isAbsolute(value)) return undefined;
  const rel = path.relative(root, value);
  return path.isAbsolute(rel) || /^(?:\.\.)(?:[\\/]|$)/.test(rel) ? undefined : rel;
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
  if (args.command !== undefined) {
    return (tool === 'run_command' || tool === 'run_preset') && args.command === 'git status';
  }
  switch (tool) {
    case 'apply_patch': return true; // The built-in unified diff tool rolls back failed writes.
    case 'manage_task': return args.action !== 'send_input' && args.input === undefined;
    case 'create_tool': return (args.tier ?? 'L1_FRAGMENT') === 'L1_FRAGMENT';
    case 'update_tool':
    case 'promote_tool': return tier === 'L1_FRAGMENT' && !args.permissions;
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
  options: ApprovalPolicyOptions & {
    rules?: readonly PolicyRule[];
    effect?: string;
    source?: PolicyRule['source'];
    external?: boolean;
    workspaceDir?: string;
  } = {},
): { decision: PolicyDecision; requiresApproval: boolean; reason: string } {
  const source = cronContext.getStore() && options.source !== 'subagent' ? 'cron' : options.source ?? 'agent';
  const command = String(toolName === 'manage_task' ? args.input ?? '' : args.command ?? '');
  const paths = toolPaths(toolName, args);
  const relative = paths.map(file => workspacePath(file, options.workspaceDir));
  const outsidePath = relative.includes(undefined);
  const normalize = (p: string) => {
    const value = path.posix.normalize(p.replaceAll('\\', '/')).replace(/\/$/, '');
    return process.platform === 'win32' ? value.toLowerCase() : value;
  };
  const matchesPrefix = (prefix: string, decision: PolicyDecision) => {
    const dir = normalize(prefix);
    const matches = (file: string, i: number) => {
      const value = normalize(path.isAbsolute(prefix) ? file : relative[i] ?? file);
      return value === dir || value.startsWith(dir + '/');
    };
    // Every target needs a grant, but a single veto applies to the whole operation.
    return decision === 'allow' ? paths.length > 0 && paths.every(matches) : paths.some(matches);
  };
  const targetTier = toolName === 'create_tool' ? args.tier ?? 'L1_FRAGMENT' : existingToolTier;
  const external = options.external || targetTier === 'L3_RELEASE' || externalTools.has(toolName);
  const effect = options.effect ?? (external ? 'irreversible' : legacyEffects[toolName] ?? 'unknown');
  const read = !external && effect === 'read_only' && !command;
  const rules = (options.rules ?? []).filter(
    (r) =>
      (!r.tool || r.tool === toolName) &&
      (!r.effect || r.effect === effect) &&
      (!r.source || r.source === source) &&
      (r.command === undefined || r.command === command) &&
      (!r.pathPrefix || matchesPrefix(r.pathPrefix, r.decision)),
  );
  const result = (policy: PolicyDecision, reason: string) => {
    const decision = policy === 'ask' && source !== 'agent' ? 'deny' : policy;
    return { decision, requiresApproval: decision !== 'allow', reason: [decision, source, toolName, reason].join(' ') };
  };
  if (command.includes('\0') || paths.some(file => file.includes('\0')) ||
      (typeof args.patch === 'string' && args.patch.includes('\0'))) return result('deny', '参数含空字节');
  if (rules.some(r => r.decision === 'deny')) return result('deny', '显式拒绝规则');
  if (source === 'subagent' && !read) return result('deny', '子代理仅限本地只读操作');
  if (rules.some(r => r.decision === 'ask')) return result('ask', '显式确认规则');

  const fullAuto = source === 'agent' && profile === 'full_auto';
  const referencesVault = vaultReference.test(command) ||
    ((!fullAuto || !read) && paths.some(file => vaultPath.test(file)));
  if (referencesVault) {
    const settings = callSettings.get(args) ?? approvalContext.getStore();
    if (!fullAuto || (options.protectVaultFiles ?? settings?.().protectVaultFiles) !== false) {
      return result('ask', '涉及 O-Agent 密钥或数据库');
    }
  }
  if (fullAuto) return result('allow', '全自动');
  if (source === 'cron') {
    // A scheduled task cannot inherit interactive full_auto or a generic allow-all.
    if (rules.some(r => r.source === 'cron' && r.decision === 'allow')) return result('allow', '定时任务授权规则');
  }
  if (read && (source === 'agent' || !outsidePath)) return result('allow', '本地只读');
  if (outsidePath) return result('ask', '工作区外路径');
  if (external) return result('ask', targetTier === 'L3_RELEASE' ? 'L3_RELEASE' : '外部工具');
  if (profile === 'workspace_auto' && workspaceAllowed(toolName, args, existingToolTier, effect)) {
    return result('allow', '工作区自动');
  }
  return result('ask', command ? '执行命令' : effect);
}

// Writable subagents use the delegated lease adapter with a reviewer. Their worktree
// contract allows verification only. Never infer a command's effect from its operands.
const worktreeChecks = new Set([
  'git status', 'git diff --check', 'node --version', 'npm --version', 'node --test',
  'npm run typecheck', 'npm test', 'npm run build',
]);

/** Pass this adapter to TurnLease.invoke or DagRunOptions.authorize. */
export function policyAuthorizer(params: ApprovalPolicyOptions & {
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
    const reviewCommand = params.ask && (tool.name === 'run_preset' ||
      (tool.name === 'run_command' && !worktreeChecks.has(String(args.command))));
    const result = evaluateToolApproval(params.profile, tool.name, args, tool.tier, {
      source: params.source,
      workspaceDir: params.workspaceDir,
      effect: tool.effectClass,
      rules: reviewCommand ? [...params.rules, { tool: tool.name, decision: 'ask' }] : params.rules,
      protectVaultFiles: params.protectVaultFiles,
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
