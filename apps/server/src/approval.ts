import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { readFileSync, realpathSync, statSync } from 'node:fs';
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

export type ApprovalDecision = 'allow' | 'allow_auto' | 'allow_tool' | 'deny';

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
// Resolve the nearest existing ancestor for new files, including symlinked parents.
function canonicalPath(file: string): string {
  try { return realpathSync.native(file); }
  catch (error) {
    const parent = path.dirname(file);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === file) throw error;
    return path.join(canonicalPath(parent), path.basename(file));
  }
}

function referencesProtectedFile(file: string, workspace?: string, vault?: string) {
  if (!workspace || !vault || vault === ':memory:') return vaultPath.test(file);
  try {
    const target = canonicalPath(path.resolve(workspace, file));
    return ['.master.key', 'harness.db', 'harness.db-wal', 'harness.db-shm'].some(name =>
      path.relative(canonicalPath(path.resolve(vault, name)), target) === '');
  } catch {
    // Unresolvable paths cannot safely rule out a protected file.
    return vaultPath.test(file);
  }
}

// Inspect literal workspace script operands before launch, including previously
// generated artifacts. Never follow a script outside the workspace for inspection.
function scriptReferencesLedger(operands: string[], workspace: string, database: string) {
  const normalize = (s: string) => s.replace(/\\+/g, '/').toLowerCase();
  for (const word of operands) {
    const file = word.replace(/^["']|["']$/g, '');
    if (!/\.(?:[cm]?[jt]s|py|ps1|bat|cmd|sh|sql)$/i.test(file)) continue;
    try {
      const target = realpathSync.native(path.resolve(workspace, file));
      const rel = path.relative(realpathSync.native(workspace), target);
      if (path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') continue;
      const stat = statSync(target);
      if (!stat.isFile()) continue;
      if (stat.size > 2 * 1024 * 1024) return 'unknown';
      const text = readFileSync(target, 'utf8');
      if (normalize(text).includes(normalize(database)) ||
          (/harness\.db/i.test(text) && /client_extensions_state/i.test(text))) {
        return /\b(update|insert|delete|replace|drop|alter)\b/i.test(text) ? 'write' : 'read';
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    }
  }
}

const externalTools = new Set([
  'web_fetch', 'web_search', 'browser_control', 'create_ui_plugin_bundle', 'update_ui_plugin_ui',
]);

// High-risk destructive shell patterns still require explicit confirmation even in full_auto.
const highRiskCommand = /\b(git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f[a-z]*d|git\s+push\s+[^|;&]*--force(?:-with-lease)?|rm\s+-[a-z]*r[a-z]*f\s+\/(?:\s|$)|drop\s+(?:table|database|schema)\b|truncate\s+table\b|mkfs(?:\.[a-z0-9]+)?\b|shutdown\b|reboot\b|format\s+[a-z]:)/i;

// Only structured file arguments have workspace semantics.
function workspacePath(value: string, root?: string): string | undefined {
  if (/(^|[\\/])\.\.([\\/]|$)|\0/.test(value)) return undefined;
  if (!/^[\\/]|^[A-Za-z]:/.test(value)) return value;
  if (!root || !path.isAbsolute(value)) return undefined;
  const rel = path.relative(root, value);
  return path.isAbsolute(rel) || /^(?:\.\.)(?:[\\/]|$)/.test(rel) ? undefined : rel;
}

export function toolPaths(tool: string, args: Record<string, unknown>): string[] {
  const paths = [args.path, args.relPath, args.filePath, args.cwd, args.root, args.targetPath,
    ...(Array.isArray(args.paths) ? args.paths : [])]
    .filter((item): item is string => typeof item === 'string');
  if (tool === 'apply_patch' && typeof args.patch === 'string') {
    // Match the patch engine: a/ and b/ are prefixes only for a paired git header.
    for (const header of args.patch.matchAll(/^--- ([^\t\r\n]+)[^\r\n]*\r?\n\+\+\+ ([^\t\r\n]+)/gm)) {
      const [, from, to] = header;
      const git = (from === '/dev/null' || from.startsWith('a/')) && (to === '/dev/null' || to.startsWith('b/'));
      for (const file of [from, to]) {
        if (file !== '/dev/null') paths.push(git ? file.substring('a/'.length) : file);
      }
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
    vaultDir?: string;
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
  const webRead = source === 'subagent' && !options.external && targetTier !== 'L3_RELEASE' &&
    (toolName === 'web_search' || toolName === 'web_fetch') &&
    (!options.effect || options.effect === 'read_only') && !command && !outsidePath;
  if (source === 'subagent' && !read && !webRead) return result('deny', '子代理仅限只读操作');
  if (rules.some(r => r.decision === 'ask')) return result('ask', '显式确认规则');

  const fullAuto = source === 'agent' && profile === 'full_auto';
  const protectedPath = (file: string) => referencesProtectedFile(file, options.workspaceDir, options.vaultDir);
  const operands = command.match(/"[^"]*"|'[^']*'|[^\s"'<>;|&=(),]+/g) ?? [];
  const referencesVault = operands.some(token => protectedPath(token.replace(/^["']|["']$/g, ''))) ||
    ((!fullAuto || !read) && paths.some(protectedPath));
  // A local agent may not use its file tools to rewrite its own live ledger, even in full_auto.
  // Shell argument screening is only a guardrail. It is not process isolation.
  if (options.workspaceDir && options.vaultDir && options.vaultDir !== ':memory:' && !read) {
    const database = path.resolve(options.vaultDir, 'harness.db');
    const ledger = (file: string) => /harness\.db(?:-wal|-shm)?$/i.test(file) && protectedPath(file);
    const shellLedger = operands.some(word => ledger(word.replace(/^["']|["']$/g, ''))) ||
      command.replaceAll('\\', '/').toLowerCase().includes(database.replaceAll('\\', '/').toLowerCase());
    if (paths.some(ledger) || (shellLedger && /\b(update|insert|delete|replace|drop|alter)\b/i.test(command)))
      return result('deny', '运行记录由宿主管理，禁止直接修改当前数据库');
    if (shellLedger) return result('ask', '命令涉及当前运行数据库');
    const script = command && scriptReferencesLedger(operands, options.workspaceDir, database);
    if (script === 'write') return result('deny', '脚本试图直接修改宿主数据库，请使用宿主提供的管理接口');
    if (script) return result('ask', script === 'read' ? '脚本涉及当前运行数据库' : '无法完整检查本地脚本');
  }
  if (referencesVault) {
    const settings = callSettings.get(args) ?? approvalContext.getStore();
    if (!fullAuto || (options.protectVaultFiles ?? settings?.().protectVaultFiles) !== false) {
      return result('ask', '涉及 O-Agent 密钥或数据库');
    }
  }
  if (webRead && profile !== 'ask_every_time' && !cronContext.getStore()) return result('allow', '子代理公开网络只读');
  if (fullAuto) return result('allow', '全自动');
  if (source === 'agent' && rules.some(r => r.source === 'agent' && r.decision === 'allow')) {
    return result('allow', '本会话已授权该工具');
  }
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

/** Pass this adapter to TurnLease.invoke or DagRunOptions.authorize. */
export function policyAuthorizer(params: ApprovalPolicyOptions & {
  profile: PermissionProfile;
  source: NonNullable<PolicyRule['source']>;
  workspaceDir: string;
  vaultDir?: string;
  rules: readonly PolicyRule[];
  ask?: (tool: CapabilityContract, input: Record<string, unknown>) => Promise<boolean>;
}) {
  return async (tool: CapabilityContract, input: Record<string, unknown>) => {
    // Isolated worktrees may read outside if profile permits, but must never mutate outside workspaceDir.
    if (tool.effectClass !== 'read_only' && toolPaths(tool.name, input).some(file => workspacePath(file, params.workspaceDir) === undefined)) {
      return false;
    }
    const args = { ...input };
    if (typeof args.path === 'string' && !args.path.includes('\0')) {
      try {
        const root = canonicalPath(path.resolve(params.workspaceDir));
        const resolved = canonicalPath(path.resolve(params.workspaceDir, args.path));
        args.path = workspacePath(resolved, root)?.split(path.sep).join('/') ?? resolved;
      } catch (error) {
        console.warn('Cannot resolve tool target', error);
        return false;
      }
    }
    const cmdText = String(args.command ?? '');
    const delegatedHighRisk = Boolean(params.ask && cmdText && highRiskCommand.test(cmdText));
    const result = evaluateToolApproval(params.profile, tool.name, args, tool.tier, {
      source: params.source,
      workspaceDir: params.workspaceDir,
      effect: tool.effectClass,
      rules: delegatedHighRisk ? [...params.rules, { tool: tool.name, decision: 'ask' }] : params.rules,
      vaultDir: params.vaultDir,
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
  private readonly sessionAllowedTools = new Map<string, Set<string>>();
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
    params: Omit<PendingApproval, 'id' | 'createdAt'> & { decision?: PolicyDecision },
    signal: AbortSignal,
  ): { approval: PendingApproval; promise: Promise<ApprovalDecision> } {
    const approval: PendingApproval = {
      ...params,
      id: newId('appr'),
      createdAt: new Date().toISOString(),
    };

    if (params.decision === 'deny') return { approval, promise: Promise.resolve('deny') };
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
    if (decision === 'allow_tool') {
      let allowed = this.sessionAllowedTools.get(entry.info.sessionId);
      if (!allowed) {
        allowed = new Set();
        this.sessionAllowedTools.set(entry.info.sessionId, allowed);
      }
      allowed.add(entry.info.toolName);
    }
    entry.resolve(decision);
    return true;
  }

  listSessionAllowedTools(sessionId: string): string[] {
    return Array.from(this.sessionAllowedTools.get(sessionId) ?? []);
  }

  clearSessionAllowedTools(sessionId: string): void {
    this.sessionAllowedTools.delete(sessionId);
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
