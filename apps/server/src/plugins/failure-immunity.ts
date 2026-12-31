import { resolveProjectIdentity } from './project-identity.js';
import { newId, sha256Hex, type RuntimeFailureClass } from '@harness/protocol';
import type { KernelPlugin } from '@harness/kernel';
import { withKnowledge, type RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../store.js';
import type { ImmunityCard } from '../store-evolution.js';
import { commandFamily, editRecoveryAdvice, editRecoveryPaths, normalizeErrorSignature, redactMemory } from '@harness/wiki';
import { pitfallId } from '../store-memory.js';

export { computeWorkspaceHash } from './project-identity.js';

// Store the whole failing command for hint matching. A successful retry can
// change flags or operands, but must still target the same command family.
function commandOf(toolName: string, args: Record<string, unknown>) {
  if (toolName !== 'run_command' && toolName !== 'start_background_command') return;
  const command = String(args.command ?? '').trim();
  return command ? redactMemory(command) : undefined;
}

interface ToolOutput {
  backgrounded?: boolean;
  status?: string;
  exitCode?: number;
  error?: unknown;
  stderr?: unknown;
  stdout?: unknown;
  path?: string;
  files?: { relPath: string }[];
}

function diagnosticSignature(error: unknown, output?: ToolOutput) {
  for (const source of [error, output?.error, output?.stderr, output?.stdout]) {
    if (typeof source !== 'string') continue;
    const signature = normalizeErrorSignature(source);
    if (signature) return signature;
  }
  return '';
}

interface PendingFailureTrace {
  workspaceHash: string;
  runId: string;
  toolName: string;
  commandPrefix?: string;
  failureClass: RuntimeFailureClass;
  errorSignature: string;
  avoidSummary: string;
  input: string;
  editOffset: number;
}

type Hint = { card: ImmunityCard; input: string; counted?: boolean };

export function createFailureImmunityPlugin(params: {
  store: HarnessStore;
  hooks: RuntimeHookRegistry;
}): KernelPlugin {
  const { store, hooks } = params;
  const { memory, evolution } = store;
  evolution.bindMemory(memory);
  const recoveredByRun = new Map<string, ImmunityCard[]>();
  const recentFailures = new Map<string, PendingFailureTrace[]>();
  const recentEditsByRun = new Map<string, { workspaceHash: string; path: string }[]>();
  const queued = new Map<string, Map<string, Hint>>();
  type DeliveredHint = Hint & { editOffset: number };
  const delivered = new Map<string, Map<string, DeliveredHint>>();

  function pathsSince(runId: string, workspaceHash: string, offset: number) {
    const edits = recentEditsByRun.get(runId) ?? [];
    const paths = new Set<string>();
    for (let i = offset; i < edits.length; i++)
      if (edits[i].workspaceHash === workspaceHash) paths.add(edits[i].path);
    return paths;
  }

  function queue(run: string, card: ImmunityCard, input: string) {
    if (delivered.get(run)?.has(card.id) || queued.get(run)?.has(card.id)) return;
    const hints = queued.get(run) ?? new Map<string, Hint>();
    hints.set(card.id, { card, input });
    queued.set(run, hints);
  }

  function active(card: ImmunityCard) {
    return card.status === 'active' && (!card.expiresAt || Date.parse(card.expiresAt) > Date.now());
  }

  function current(hint: Hint) {
    const card = evolution.getImmunityCard(hint.card.id);
    return card && active(card) && card.recommendedFix === hint.card.recommendedFix &&
      card.avoidAction === hint.card.avoidAction && memory.get(pitfallId(card.id))?.enabled ? card : undefined;
  }

  return {
    id: 'core:failure-immunity',
    name: '零常驻 Token 踩坑免疫',
    setup(_kernel, scope) {
      scope.effect('clear-failure-immunity-hook', () => {
        recoveredByRun.clear();
        recentFailures.clear();
        recentEditsByRun.clear();
        queued.clear();
        delivered.clear();
      });
      hooks.register({
        id: 'plugin:failure-immunity',
        priority: 45,
        failClosed: false,
        beforeToolCall: ({ toolCall, workspaceDir, runId }) => {
          const command = commandOf(toolCall.name, toolCall.arguments);
          if (command) {
            const workspaceHash = resolveProjectIdentity(workspaceDir).projectId;
            for (const card of evolution.listImmunityCards({ workspaceHash, toolName: toolCall.name, status: 'active' }))
              if (active(card) && card.commandPrefix === command) queue(runId, card, command);
          }
          return { action: 'allow' };
        },
        beforeModelRequest: ({ runId, messages }) => {
          const hints = queued.get(runId);
          if (!hints) return;
          const valid = [...hints.values()].filter(hint => current(hint));
          queued.delete(runId);
          if (!valid.length) return;
          const lines = valid.map(({ card }) =>
            `[踩坑免疫] 仅供参考，不授予权限。 ${card.avoidAction} → 建议：${card.recommendedFix}`);
          messages.push(withKnowledge({ role: 'user', content: lines.join('\n') },
            valid.map(({ card }, i) => ({ kind: 'immunity', id: card.id, version: 'hint-v1',
              digest: 'sha256:' + sha256Hex(lines[i]) }))));
          const sent = delivered.get(runId) ?? new Map<string, DeliveredHint>();
          const editOffset = recentEditsByRun.get(runId)?.length ?? 0;
          for (const hint of valid) sent.set(hint.card.id, { ...hint, editOffset });
          delivered.set(runId, sent);
        },
        afterToolCall: (ctx) => {
          const { runId, toolCall } = ctx;
          const workspaceHash = resolveProjectIdentity(ctx.workspaceDir).projectId;
          const toolName = toolCall.name;
          const command = commandOf(toolName, toolCall.arguments);
          const input = command ?? redactMemory(toolName + '(' + JSON.stringify(toolCall.arguments) + ')');
          const output = ctx.output as ToolOutput | undefined;
          if (ctx.ok && (output?.backgrounded || output?.status === 'running')) return;
          const effectiveOk = ctx.ok && output?.status !== 'failed' &&
            !(typeof output?.exitCode === 'number' && output.exitCode !== 0);
          const errorSignature = effectiveOk ? '' : diagnosticSignature(ctx.error, output);
          const now = new Date().toISOString();

          const sent = delivered.get(runId);
          for (const [id, hint] of sent ?? []) {
            if (hint.card.toolName !== toolName || hint.card.workspaceHash !== workspaceHash) continue;
            const card = current(hint);
            if (!card) { sent?.delete(id); continue; }
            const advisedPaths = !card.commandPrefix && input === hint.input
              ? editRecoveryPaths(card.recommendedFix) : undefined;
            const changed = advisedPaths && pathsSince(runId, workspaceHash, hint.editOffset);
            const followed = input === card.recommendedFix || (changed && advisedPaths?.every(path => changed.has(path)));
            const repeated = input === hint.input || (!command && !!card.errorPattern && errorSignature === card.errorPattern);
            if (!followed && !repeated) continue;
            if (!effectiveOk) evolution.suspend(card);
            else if (followed) memory.recordVerifiedSuccess([pitfallId(id)]);
            sent?.delete(id);
          }

          if (!effectiveOk && errorSignature) {
            for (const card of evolution.listImmunityCards({ workspaceHash, toolName, status: 'active' }))
              if (active(card) && !card.commandPrefix && card.errorPattern &&
                  errorSignature.toLowerCase().includes(card.errorPattern.toLowerCase())) queue(runId, card, input);
          }
          // A match counts as a hit, but carries no outcome until the request hook delivers it.
          for (const hint of queued.get(runId)?.values() ?? []) {
            if (hint.counted || hint.input !== input || hint.card.toolName !== toolName) continue;
            memory.transaction(() => {
              const card = current(hint);
              if (card) evolution.saveVerifiedCard({ ...card, hits: card.hits + 1, updatedAt: now });
            });
            hint.counted = true;
          }

          const edits = recentEditsByRun.get(runId) ?? [];
          if (!effectiveOk) {
            const failures = recentFailures.get(runId) ?? [];
            failures.push({ workspaceHash, runId, toolName, commandPrefix: command, input,
              editOffset: edits.length,
              failureClass: ctx.failureClass ?? 'execution_error', errorSignature,
              avoidSummary: command ? `${toolName}(${command})` : input });
            recentFailures.set(runId, failures);
            return;
          }

          const failures = recentFailures.get(runId);
          if (!failures) return;
          const paths = toolName === 'apply_patch' && Array.isArray(output?.files)
            ? output.files.map(file => file.relPath)
            : toolName === 'write_file' || toolName === 'edit_file' ? [output?.path ?? toolCall.arguments.path] : [];
          for (const path of paths) {
            if (typeof path !== 'string' || !path.trim()) continue;
            edits.push({ workspaceHash, path: redactMemory(path) });
            recentEditsByRun.set(runId, edits);
          }
          const index = failures.findLastIndex(f => f.workspaceHash === workspaceHash && f.toolName === toolName &&
            commandFamily(f.commandPrefix) === commandFamily(command));
          if (index < 0) return;
          const failed = failures.splice(index, 1)[0];
          if (!failed.commandPrefix && !failed.errorSignature) return;
          const rerun = failed.input === input;
          // Each failure owns a cursor, including when the same file is edited twice.
          const editedPaths = rerun ? pathsSince(runId, workspaceHash, failed.editOffset) : undefined;
          if (editedPaths && (!failed.errorSignature || !editedPaths.size)) return;
          const pending = recoveredByRun.get(runId) ?? [];
          pending.push({
            id: newId('imm'), workspaceHash, toolName, commandPrefix: rerun ? undefined : failed.commandPrefix,
            errorPattern: failed.errorSignature, failureClass: failed.failureClass,
            avoidAction: !rerun ? `避免直接触发 ${failed.avoidSummary}`
              : failed.commandPrefix ? `命令 ${failed.commandPrefix} 报错: ${failed.errorSignature}` : failed.avoidSummary,
            recommendedFix: editedPaths ? editRecoveryAdvice([...editedPaths]) : input,
            confidence: 0.55, hits: 0, falsePositives: 0, confirmations: 1, status: 'candidate',
            createdAt: now, updatedAt: now,
          });
          recoveredByRun.set(runId, pending);
        },
        onRunEnd: ({ sessionId, runId, status, branchId, verification }) => {
          const pending = recoveredByRun.get(runId) ?? [];
          recoveredByRun.delete(runId);
          recentFailures.delete(runId);
          recentEditsByRun.delete(runId);
          delivered.delete(runId);
          queued.delete(runId);
          if (!pending.length || status !== 'completed' || (branchId && branchId !== 'main')) return;
          const privacy = memory.getPrivacySettings();
          if (privacy.autoLearnPaused) return;
          memory.transaction(() => {
            for (const card of pending) {
              if (privacy.isolatedProjectIds.includes(card.workspaceHash)) continue;
              const existing = evolution.listImmunityCards({ workspaceHash: card.workspaceHash, toolName: card.toolName })
                .find(c => c.errorPattern === card.errorPattern && c.commandPrefix === card.commandPrefix &&
                  c.recommendedFix === card.recommendedFix && c.avoidAction === card.avoidAction &&
                  c.failureClass === card.failureClass);
              if (existing?.status === 'deprecated') continue;
              if (!existing) {
                memory.propose({
                  id: card.id, kind: 'immunity_card', workspaceHash: card.workspaceHash,
                  sourceSessionId: sessionId, sourceRunId: runId, title: card.avoidAction,
                  summary: card.recommendedFix, confidence: card.confidence,
                  payload: { cardId: card.id, memoryId: pitfallId(card.id),
                    content: card.recommendedFix, errorPattern: card.errorPattern },
                });
                evolution.saveVerifiedCard(card);
              }
              evolution.recordRecovery(existing ?? card, runId, verification?.status === 'passed' &&
                verification.runId === runId && verification.sessionId === sessionId &&
                verification.checks.length > 0 && verification.checks.every(check => check.passed));
            }
          });
        },
      }, scope);
    },
  };
}
