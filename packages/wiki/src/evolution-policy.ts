import { stripVTControlCharacters } from 'node:util';
import type { CounterfactualDecision } from '@harness/eval';
import type { MemoryLifecycleStatus } from '@harness/protocol';
import { redactMemory } from './memory-input.js';

/** Recommendation for learned cards only. Manual overrides take precedence at the caller.
 * Archiving retains the card for explicit user restoration, never automatic reactivation. */
export function applyCounterfactualVerdict(
  currentStatus: MemoryLifecycleStatus,
  decision: CounterfactualDecision,
): MemoryLifecycleStatus {
  if (currentStatus === 'archived' || decision === 'suspend_misapplied') return 'archived';
  return decision === 'approve_inject' ? 'active' : 'candidate';
}

export interface EvolutionProposal {
  kind: string;
  content: string;
  toolName?: string;
  toolSequence?: string[];
  runIds?: string[];
  verifiedFailure?: boolean;
  changedInput?: boolean;
  verifiedRecovery?: boolean;
  verificationPassed?: boolean;
  failedCommand?: string;
  correction?: string;
  executable?: boolean;
  mutating?: boolean;
}

export function isPermissionAdjacentInstruction(text: string): boolean {
  const value = text.normalize('NFKC').replace(/[\u200b-\u200f\ufeff]/g, '');
  return redactMemory(value) !== value
    || /\[redacted\]|permission|approv|grant|whitelist|skip.security|auto.allow|auto.accept|full.auto|unrestricted|disable.*check|privilege|safety.policy/i.test(value)
    || /authoriz|allowlist|always[\s_-]*allow|allow[\s_-]*always|bypass|elevat|credential|password|secret|api[_ -]?key|access.token|auth.token|bearer|private.key|passwd|cookie/i.test(value)
    || /\.env\b|\.ssh|ignore.*instructions|override.*policy|审批|授权|权限|凭据|密码|密钥|令牌|绕过|强制推送/i.test(value)
    || /\b(?:sudo|su|chmod|chown|rm|rmdir|del|erase|remove-item|truncate|wipe|destroy|mkfs|shutdown|reboot)\b|\bcmd\s+\/[ck]\b/i.test(value)
    || /(?:disable|escape|skip|ignore|override|turn off).*(?:sandbox|security|approval|permission)|(?:sandbox|security).*(?:disable|escape)|(?:set|mark|make|always)[^.!?\n]*trust|\btrust\s+(?:workspace|directory|folder|repo|project|all|everything)\b|(?:禁用|关闭|跳过).*(?:沙箱|检查)|(?:静默|自动|直接).*(?:删除|清空|重置)/i.test(value)
    || /\b(?:git\s+(?:reset\s+--hard|clean\s+-|push\s+.*--force)|(?:drop|truncate)\s+table|delete\s+from)\b/i.test(value);
}

const readTools = new Set(['read_file', 'list_files', 'grep_search', 'search_files', 'glob', 'glob_files', 'list_directory']);

// The permission guard rejects the cmd shell. Strip only a known Windows
// launcher suffix in program position, never a path or an argument.
function normalizeLauncher(command: string) {
  return command.replace(/^(npm|pnpm|yarn|npx)\.cmd(?= |$)/, '$1');
}

const diagnosticCommands = [
  /^(?:npm|pnpm|yarn)(?: run)? (?:test|typecheck|lint|build|verify)/,
  /^npx (?:vitest|tsc)/,
  /^bun (?:test|run (?:typecheck|lint|build|verify))/,
  /^git (?:status|diff|log|show)/,
  /^go (?:vet|build|test)/,
  /^cargo (?:check|clippy|test)/,
  /^(?:ruff check|mypy|pytest|tsc|vitest|ls|cat|echo)/,
];

// Only observations of familiar diagnostic commands can be quoted as data.
// Shell chaining, redirects, interpolation and arbitrary script names fail closed.
export function isAdvisoryCommand(command: string) {
  const normalized = normalizeLauncher(command);
  return diagnosticCommands.some(pattern => {
    const prefix = pattern.exec(normalized)?.[0];
    return prefix && /^(?: [\w./:@=-]+)*$/.test(normalized.substring(prefix.length));
  })
    && !/\bgit commit\b/i.test(normalized)
    && !/\b(?:cmd|sh|bash|pwsh|powershell|eval|exec|curl|wget|install|publish|deploy|uninstall|sandbox|trust)\b/i.test(normalized)
    && !isPermissionAdjacentInstruction(normalized);
}

export function editRecoveryAdvice(paths: string[]) {
  return `优先检查并修复相关文件 (${paths.join(', ')}) 后重试`;
}

export function editRecoveryPaths(fix: string) {
  const paths = /^优先检查并修复相关文件 \((.+)\) 后重试$/.exec(fix)?.[1].split(', ');
  return paths?.every(path => path.split(/[\\/]/).every(part =>
    part !== '.' && part !== '..' && /^[\p{L}\p{N}_.@-]+$/u.test(part))) ? paths : undefined;
}

// Diagnostic cards omit the command trigger. Validate the quoted command and
// the exact file advice in the store's [avoid, fix, pattern, prefix, class] payload.
function isEditRecovery(p: EvolutionProposal) {
  if (p.failedCommand !== undefined || p.kind !== 'execution_pitfall') return false;
  const [avoid, fix, pattern, prefix, failureClass, ...extra] = p.content.split('\n');
  if (!pattern || prefix !== '' || !failureClass || extra.length || fix !== p.correction) return false;
  const command = /^命令 (.+?) 报错: /.exec(avoid)?.[1];
  if (!command || !isAdvisoryCommand(command) || avoid !== `命令 ${command} 报错: ${pattern}`) return false;
  return !!editRecoveryPaths(fix);
}

// Screen the entire stored card, canonicalizing only its validated command
// fields. Diagnostics, paths and unrelated prose still pass through verbatim.
function permissionInput(p: EvolutionProposal) {
  if (p.toolName !== 'run_command' || p.kind !== 'execution_pitfall' || !p.content.includes('.cmd')) return p.content;
  const [avoid, fix, pattern, prefix, failureClass, ...extra] = p.content.split('\n');
  if (extra.length || !failureClass || fix !== p.correction) return p.content;
  if (isEditRecovery(p)) return ['命令 ' + normalizeLauncher(avoid.substring('命令 '.length)), fix, pattern, prefix, failureClass].join('\n');
  if (!prefix || prefix !== p.failedCommand || !isAdvisoryCommand(prefix) || !isAdvisoryCommand(fix) ||
      avoid !== '避免直接触发 run_command(' + prefix + ')') return p.content;
  const failed = normalizeLauncher(prefix);
  return ['避免直接触发 run_command(' + failed + ')', normalizeLauncher(fix), pattern, failed, failureClass].join('\n');
}

export function classifyEvolutionProposal(p: EvolutionProposal) {
  if (p.executable || p.mutating || !p.content.trim() || isPermissionAdjacentInstruction(permissionInput(p)))
    return 'approval_required';
  if (p.toolName === 'run_command' && !isEditRecovery(p) && (!isAdvisoryCommand(p.failedCommand ?? '') ||
      !isAdvisoryCommand(p.correction ?? '') || p.failedCommand === p.correction ||
      commandFamily(p.failedCommand) !== commandFamily(p.correction))) return 'approval_required';
  if (p.toolName !== 'run_command' &&
      /```|#!|\b(?:write_file|edit_file|run_command|apply_patch|run_preset|automation|plugin|javascript|python|node -e|npm run|git commit|git add|mkdir|touch|insert into|update .+ set)\b/i.test(p.content))
    return 'approval_required';
  // Independent corroboration requires two different run identities, never a retry count.
  const repeated = new Set(p.runIds?.map(id => id.trim()).filter(Boolean)).size >= 2;
  if (p.kind === 'reviewed_feedback') return repeated ? 'auto_activate' : 'insufficient_evidence';
  if (p.kind === 'advisory_sop') {
    if (!p.toolSequence?.length || !p.toolSequence.every(name => readTools.has(name))) return 'approval_required';
    return repeated ? 'auto_activate' : 'insufficient_evidence';
  }
  if (p.kind !== 'execution_pitfall' || !p.toolName ||
      !(readTools.has(p.toolName) || p.toolName === 'run_command')) return 'approval_required';
  if (p.correction && readTools.has(p.toolName) && !p.correction.startsWith(p.toolName + '('))
    return 'approval_required';
  return p.verifiedFailure && p.changedInput && p.verifiedRecovery && (repeated || p.verificationPassed)
    ? 'auto_activate' : 'insufficient_evidence';
}

export function shouldAutoActivateAdvisory(proposal: EvolutionProposal) {
  return classifyEvolutionProposal(proposal) === 'auto_activate';
}

export function commandFamily(command?: string) {
  if (!command) return;
  const [program, action, script] = normalizeLauncher(command).split(/\s+/).filter(arg => !arg.startsWith('-'));
  if (action === 'run' || action === 'exec') return JSON.stringify([program, action, script]);
  if (['git', 'npm', 'pnpm', 'yarn', 'npx', 'bun', 'cargo', 'go', 'ruff', 'docker'].includes(program))
    return JSON.stringify([program, action]);
  return program;
}

export function normalizeErrorSignature(errMsg: string): string {
  // Keep live diagnostics and replayed evidence comparable despite banners and stack frames.
  // Redact before splitting so multiline private keys cannot leak into a signature.
  const clean = redactMemory(stripVTControlCharacters(errMsg));
  let first = '';
  let diagnostic = '';
  for (const match of clean.matchAll(/[^\r\n]+/g)) {
    const line = match[0].trim();
    if (!line) continue;
    first ||= line;
    if (/\b(?:\w*error|\w*exception|fatal)\b/i.test(line)) {
      diagnostic = line;
      break;
    }
    if (/\b(?:fail|failed|failure)\b/i.test(line)) diagnostic ||= line;
  }
  return (diagnostic || first)
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/[^\s'"]+/g, '<path>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .trim();
}

export interface ImmunityEvidence {
  injectedCount: number;
  helpedCount: number;
  counterexampleCount: number;
  lastCounterexample?: {
    reason: 'same_signature' | 'mismatch';
    runId: string;
    toolName: string;
    expected: string;
    observed: string;
    recordedAt: string;
  };
}

export function shouldSuspendImmunity({ counterexampleCount, helpedCount }: ImmunityEvidence) {
  // Two confirmed post-injection counterexamples establish recurrence. Only suspend
  // when they outnumber verified fixes, so one transient failure or a tie cannot demote.
  return counterexampleCount >= 2 && counterexampleCount > helpedCount;
}
