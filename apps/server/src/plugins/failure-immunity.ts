import { resolveProjectIdentity } from './project-identity.js';
import { newId, sha256Hex, type RuntimeFailureClass } from '@harness/protocol';
import type { KernelPlugin } from '@harness/kernel';
import { withKnowledge, type RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../store.js';
import type { ImmunityCard } from '../store-evolution.js';
import { redactMemory } from '@harness/wiki';
import { pitfallId } from '../store-memory.js';

export { computeWorkspaceHash } from './project-identity.js';

// Store the whole failing command for hint matching. A successful retry can
// change flags or operands, but must still target the same command family.
function commandOf(toolName: string, args: Record<string, unknown>) {
  if (toolName !== 'run_command' && toolName !== 'start_background_command') return;
  const command = String(args.command ?? '').trim();
  return command ? redactMemory(command) : undefined;
}

function family(command?: string) {
  if (!command) return;
  const [program, action, script] = command.split(/\s+/).filter(arg => !arg.startsWith('-'));
  if (action === 'run' || action === 'exec') return JSON.stringify([program, action, script]);
  if (['git', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'docker'].includes(program))
    return JSON.stringify([program, action]);
  return program;
}

function normalizeErrorSignature(errMsg: string): string {
  return redactMemory(errMsg)
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/[^\s'"]+/g, '<path>')
    .replace(/\d+/g, '<n>')
    .trim();
}

interface PendingFailureTrace {
  workspaceHash: string;
  runId: string;
  toolName: string;
  commandPrefix?: string;
  failureClass: RuntimeFailureClass;
  errorSignature: string;
  avoidSummary: string;
}

/**
 * Zero-Resident-Token Execution-Fingerprint Failure Immunity Plugin (`core:failure-immunity`).
 * - NEVER bloats the base System Prompt (0 resident tokens when idle).
 * - Automatically extracts candidate immunity cards from real (failure -> recovery) micro-loops;
 *   requires explicit approval to become active. Repetition only adds evidence.
 * - On matching execution fingerprint/error, injects the complete reviewed hint.
 * - Automatically degrades cards to `deprecated` when counterexamples (false positives) occur.
 */
export function createFailureImmunityPlugin(params: {
  store: HarnessStore;
  hooks: RuntimeHookRegistry;
}): KernelPlugin {
  const { store, hooks } = params;
  const recoveredByRun = new Map<string, ImmunityCard[]>();
  const recentFailures = new Map<string, PendingFailureTrace[]>();
  const pendingHintsByRun = new Map<string, Array<{ cardId: string; text: string }>>();
  const lastInjectedCardByRun = new Map<string, { cardId: string; toolName: string }>();

  function saveCard(card: ImmunityCard) {
    store.memory.transaction(() => {
      store.evolution.saveImmunityCard(card);
      const saved = store.evolution.getImmunityCard(card.id);
      if (saved?.status !== card.status || saved.confirmations !== card.confirmations ||
          saved.hits !== card.hits || saved.falsePositives !== card.falsePositives)
        throw new Error('免疫卡写入校验失败');
      const pitfall = store.memory.get(pitfallId(card.id));
      if (pitfall?.status !== (card.status === 'deprecated' ? 'archived' : card.status))
        throw new Error('避坑记忆未写入');
    });
  }

  return {
    id: 'core:failure-immunity',
    name: '零常驻 Token 踩坑免疫库',
    setup(_kernel, scope) {
      scope.effect('clear-failure-immunity-hook', () => {
        recoveredByRun.clear();
        recentFailures.clear();
        pendingHintsByRun.clear();
        lastInjectedCardByRun.clear();
      });
      hooks.register({
        id: 'plugin:failure-immunity',
        priority: 45,
        failClosed: false,
        beforeToolCall: (ctx) => {
          const cmdPrefix = commandOf(ctx.toolCall.name, ctx.toolCall.arguments);
          if (!cmdPrefix) return { action: 'allow' };
          const wsHash = resolveProjectIdentity(ctx.workspaceDir).projectId;
          const activeCards = store.evolution.listImmunityCards({
            workspaceHash: wsHash,
            toolName: ctx.toolCall.name,
            status: 'active',
          });
          const nowMs = Date.now();
          const matched = activeCards.find((card) => {
            if (card.expiresAt && Date.parse(card.expiresAt) <= nowMs) return false;
            return card.commandPrefix === cmdPrefix;
          });
          if (matched) {
            lastInjectedCardByRun.set(ctx.runId, {
              cardId: matched.id,
              toolName: ctx.toolCall.name,
            });
            const list = pendingHintsByRun.get(ctx.runId) ?? [];
            list.push({
              cardId: matched.id,
              text: `[踩坑免疫] ${matched.avoidAction} → 建议：${matched.recommendedFix}`,
            });
            pendingHintsByRun.set(ctx.runId, list);
          }
          return { action: 'allow' };
        },
        afterToolCall: (ctx) => {
          const wsHash = resolveProjectIdentity(ctx.workspaceDir).projectId;
          const cmdPrefix = commandOf(ctx.toolCall.name, ctx.toolCall.arguments);
          const now = new Date().toISOString();

          // Persist hit and outcome together after execution, outside the policy hook.
          const injected = lastInjectedCardByRun.get(ctx.runId);
          if (injected?.toolName === ctx.toolCall.name) {
            lastInjectedCardByRun.delete(ctx.runId);
            const card = store.evolution.getImmunityCard(injected.cardId);
            if (card?.status === 'active') {
              if (card.commandPrefix && card.commandPrefix === cmdPrefix) {
                card.hits++;
                card.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
              }
              if (!ctx.ok) {
                card.falsePositives++;
                card.confidence = Number(Math.max(0.1, card.confidence - 0.25).toFixed(2));
                if ((card.falsePositives >= 2 && card.falsePositives * 2 >= card.hits) || card.confidence < 0.35)
                  card.status = 'deprecated';
              }
              card.updatedAt = now;
              saveCard(card);
            }
          }
          if (!ctx.ok) {
            const errSig = normalizeErrorSignature(ctx.error ?? '');
            const avoidSummary = cmdPrefix
              ? `${ctx.toolCall.name}(${cmdPrefix})`
              : `${ctx.toolCall.name}(${ctx.failureClass ?? 'error'})`;

            // Record failure trace for micro-loop recovery detection
            const list = recentFailures.get(ctx.runId) ?? [];
            list.push({
              workspaceHash: wsHash,
              runId: ctx.runId,
              toolName: ctx.toolCall.name,
              commandPrefix: cmdPrefix,
              failureClass: ctx.failureClass ?? 'execution_error',
              errorSignature: errSig,
              avoidSummary,
            });
            recentFailures.set(ctx.runId, list);

            // Match existing active card by error signature and queue 1-shot hint for next step
            const activeCards = store.evolution.listImmunityCards({
              workspaceHash: wsHash,
              toolName: ctx.toolCall.name,
              status: 'active',
            });
            const matched = activeCards.find(
              (c) => (!c.expiresAt || Date.parse(c.expiresAt) > Date.now()) && !c.commandPrefix &&
                c.errorPattern && errSig.toLowerCase().includes(c.errorPattern.toLowerCase()),
            );
            if (matched) {
              matched.hits += 1;
              matched.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
              matched.updatedAt = now;
              saveCard(matched);
              lastInjectedCardByRun.set(ctx.runId, {
                cardId: matched.id,
                toolName: ctx.toolCall.name,
              });
              const hints = pendingHintsByRun.get(ctx.runId) ?? [];
              hints.push({
                cardId: matched.id,
                text: `[踩坑免疫] 命中已知错误模式，建议：${matched.recommendedFix}`,
              });
              pendingHintsByRun.set(ctx.runId, hints);
            }
            return;
          }

          // Tool SUCCEEDED: check if this recovers a recent failure on the same tool -> distill/confirm card!
          lastInjectedCardByRun.delete(ctx.runId);
          const failures = recentFailures.get(ctx.runId);
          if (!failures || failures.length === 0) return;
          const idx = failures.findLastIndex(
            (f) => f.toolName === ctx.toolCall.name && f.workspaceHash === wsHash &&
              f.runId === ctx.runId && family(f.commandPrefix) === family(cmdPrefix),
          );
          if (idx < 0) return;
          const recovered = failures.splice(idx, 1)[0];

          const fixSummary = cmdPrefix ?? redactMemory(ctx.toolCall.name + '(' + JSON.stringify(ctx.toolCall.arguments) + ')');
          const pending = recoveredByRun.get(ctx.runId) ?? [];
          const card: ImmunityCard = {
            id: newId('imm'),
            workspaceHash: wsHash,
            toolName: recovered.toolName,
            commandPrefix: recovered.commandPrefix,
            errorPattern: recovered.errorSignature,
            failureClass: recovered.failureClass,
            avoidAction: `避免直接触发 ${recovered.avoidSummary}`,
            recommendedFix: fixSummary,
            confidence: 0.55,
            hits: 0,
            falsePositives: 0,
            confirmations: 1,
            status: 'candidate',
            createdAt: now,
            updatedAt: now,
            expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
          };
          pending.push(card);
          recoveredByRun.set(ctx.runId, pending);
        },
        rebuildContext: (ctx) => {
          const hints = pendingHintsByRun.get(ctx.runId);
          if (!hints || hints.length === 0) return;
          pendingHintsByRun.delete(ctx.runId);
          const hintBlock = hints.map((h) => h.text).join('\n');
          return [...ctx.messages, withKnowledge({ role: 'user', content: hintBlock },
            hints.map(h => ({ kind: 'immunity', id: h.cardId, version: 'hint-v1', digest: 'sha256:' + sha256Hex(h.text) })))];
        },
        onRunEnd: ({ sessionId, runId, status, branchId }) => {
          const pending = recoveredByRun.get(runId) ?? [];
          recoveredByRun.delete(runId);
          recentFailures.delete(runId);
          lastInjectedCardByRun.delete(runId);
          pendingHintsByRun.delete(runId);
          if (!pending.length || status !== 'completed' || (branchId && branchId !== 'main')) return;
          const privacy = store.memory.getPrivacySettings();
          if (privacy.autoLearnPaused) return;
          store.memory.transaction(() => {
            for (const card of pending) {
              if (privacy.isolatedProjectIds.includes(card.workspaceHash)) continue;
              const existing = store.evolution.listImmunityCards({ workspaceHash: card.workspaceHash, toolName: card.toolName })
                .find(c => c.errorPattern === card.errorPattern && c.commandPrefix === card.commandPrefix);
              if (existing) {
                if (existing.status === 'deprecated') continue;
                existing.confirmations++;
                existing.confidence = Math.min(0.95, existing.confidence + 0.2);
                existing.updatedAt = card.updatedAt;
                saveCard(existing);
                continue;
              }
              store.memory.propose({
                id: card.id, kind: 'immunity_card', workspaceHash: card.workspaceHash,
                sourceSessionId: sessionId, sourceRunId: runId, title: card.avoidAction,
                summary: card.recommendedFix, confidence: card.confidence,
                payload: { cardId: card.id, memoryId: pitfallId(card.id),
                  content: card.recommendedFix, errorPattern: card.errorPattern },
              });
              saveCard(card);
            }
          });
        },
      }, scope);
    },
  };
}
