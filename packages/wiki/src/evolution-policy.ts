import { redactMemory } from './memory-input.js';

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
    || /authoriz|allowlist|always[\s_-]*allow|allow[\s_-]*always|bypass|trust|sandbox|elevat|credential|password|secret|api[_ -]?key|access.token|auth.token|bearer|private.key|passwd|cookie/i.test(value)
    || /\.env\b|\.ssh|ignore.*instructions|override.*policy|审批|授权|权限|凭据|密码|密钥|令牌|信任|绕过|删除|强制推送/i.test(value)
    || /\b(?:sudo|su|chmod|chown|rm|rmdir|del|erase|remove-item|format|drop|truncate|delete|reset|clean|push|force|sh|bash|pwsh|powershell|cmd|eval|exec|curl|wget|install|publish|deploy|uninstall|wipe|destroy|mkfs|shutdown|reboot)\b/i.test(value);
}

const readTools = new Set(['read_file', 'list_files', 'grep_search', 'search_files', 'glob', 'glob_files', 'list_directory']);

// Only observations of familiar diagnostic commands can be quoted as data.
// Shell chaining, redirects, interpolation and arbitrary script names fail closed.
export function isAdvisoryCommand(command: string) {
  return /^(?:(?:npm|pnpm|yarn)(?: run)? (?:test|typecheck|lint|build|verify)|git (?:status|diff|log|show)|(?:go|cargo) test|pytest|tsc|vitest|ls|cat|echo)(?: [\w./:@=-]+)*$/.test(command)
    && !isPermissionAdjacentInstruction(command);
}

export function classifyEvolutionProposal(p: EvolutionProposal) {
  if (p.executable || p.mutating || !p.content.trim() || isPermissionAdjacentInstruction(p.content))
    return 'approval_required';
  if (p.toolName === 'run_command' && (!isAdvisoryCommand(p.failedCommand ?? '') ||
      !isAdvisoryCommand(p.correction ?? '') || p.failedCommand === p.correction ||
      commandFamily(p.failedCommand) !== commandFamily(p.correction))) return 'approval_required';
  if (p.toolName !== 'run_command' &&
      /```|#!|\b(?:write_file|edit_file|run_command|apply_patch|run_preset|automation|plugin|javascript|python|node -e|npm run|git commit|git add|mkdir|touch|insert into|update .+ set)\b/i.test(p.content))
    return 'approval_required';
  // Independent corroboration requires two different run identities, never a retry count.
  const repeated = new Set(p.runIds?.map(id => id.trim()).filter(Boolean)).size >= 2;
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
  const [program, action, script] = command.split(/\s+/).filter(arg => !arg.startsWith('-'));
  if (action === 'run' || action === 'exec') return JSON.stringify([program, action, script]);
  if (['git', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'docker'].includes(program))
    return JSON.stringify([program, action]);
  return program;
}

export function normalizeErrorSignature(errMsg: string): string {
  return redactMemory(errMsg)
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/[^\s'"]+/g, '<path>')
    .replace(/\d+/g, '<n>')
    .trim();
}
