import { resolveProjectIdentity } from './project-identity.js';
import { newId, sha256Hex, type RuntimeFailureClass } from '@harness/protocol';
import type { KernelPlugin } from '@harness/kernel';
import { withKnowledge, type RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../store.js';
import type { ImmunityCard } from '../store-evolution.js';
import { pitfallId } from '../store-memory.js';

export { computeWorkspaceHash } from './project-identity.js';

function extractCommandPrefix(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName !== 'run_command' && toolName !== 'start_background_command') return undefined;
  const cmd = String(args.command ?? '').trim();
  if (!cmd) return undefined;
  const tokens = cmd.split(/\s+/).slice(0, 2);
  return tokens.join(' ').toLowerCase().slice(0, 48);
}

function normalizeErrorSignature(errMsg: string): string {
  return errMsg
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/[^\s'"]+/g, '<path>')
    .replace(/\d+/g, '<n>')
    .trim()
    .slice(0, 140);
}

interface PendingFailureTrace {
  workspaceHash: string;
  runId: string;
  command: unknown;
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
 * - On matching execution fingerprint/error, injects a single concise (<=120 char) hint.
 * - Automatically degrades cards to `deprecated` when counterexamples (false positives) occur.
 */
export function createFailureImmunityPlugin(params: {
  store: HarnessStore;
  hooks: RuntimeHookRegistry;
}): KernelPlugin {
  const { store, hooks } = params;
  const recoveredByRun = new Map<string, ImmunityCard[]>();
  const recentFailures = new Map<string, PendingFailureTrace[]>();
  const pendingHintsBySession = new Map<string, Array<{ cardId: string; text: string }>>();
  const lastInjectedCardBySession = new Map<string, { cardId: string; toolName: string }>();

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
        pendingHintsBySession.clear();
        lastInjectedCardBySession.clear();
      });
      hooks.register({
        id: 'plugin:failure-immunity',
        priority: 45,
        failClosed: false,
        beforeToolCall: (ctx) => {
          const wsHash = resolveProjectIdentity(ctx.workspaceDir).projectId;
          const cmdPrefix = extractCommandPrefix(ctx.toolCall.name, ctx.toolCall.arguments);
          const activeCards = store.evolution.listImmunityCards({
            workspaceHash: wsHash,
            toolName: ctx.toolCall.name,
            status: 'active',
          });
          const nowMs = Date.now();
          const matched = activeCards.find((card) => {
            if (card.expiresAt && Date.parse(card.expiresAt) <= nowMs) return false;
            if (card.commandPrefix && cmdPrefix && !cmdPrefix.startsWith(card.commandPrefix)) return false;
            return Boolean(card.commandPrefix && cmdPrefix);
          });
          if (matched) {
            matched.hits += 1;
            matched.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
            matched.updatedAt = new Date().toISOString();
            saveCard(matched);
            lastInjectedCardBySession.set(ctx.sessionId, {
              cardId: matched.id,
              toolName: ctx.toolCall.name,
            });
            const list = pendingHintsBySession.get(ctx.sessionId) ?? [];
            list.push({
              cardId: matched.id,
              text: `[踩坑免疫] ${matched.avoidAction} → 建议：${matched.recommendedFix}`.slice(0, 120),
            });
            pendingHintsBySession.set(ctx.sessionId, list);
          }
          return { action: 'allow' };
        },
        afterToolCall: (ctx) => {
          const wsHash = resolveProjectIdentity(ctx.workspaceDir).projectId;
          const cmdPrefix = extractCommandPrefix(ctx.toolCall.name, ctx.toolCall.arguments);
          const now = new Date().toISOString();

          if (!ctx.ok) {
            // Counterexample decay: if an active immunity card was just injected and this call STILL failed
            const injected = lastInjectedCardBySession.get(ctx.sessionId);
            if (injected && injected.toolName === ctx.toolCall.name) {
              lastInjectedCardBySession.delete(ctx.sessionId);
              const card = store.evolution.getImmunityCard(injected.cardId);
              if (card && card.status === 'active') {
                card.falsePositives += 1;
                card.confidence = Number(Math.max(0.1, card.confidence - 0.25).toFixed(2));
                if ((card.falsePositives >= 2 && card.falsePositives * 2 >= card.hits) || card.confidence < 0.35) {
                  card.status = 'deprecated';
                }
                card.updatedAt = now;
                saveCard(card);
              }
            }

            const errSig = normalizeErrorSignature(ctx.error ?? '');
            const avoidSummary = cmdPrefix
              ? `${ctx.toolCall.name}(${cmdPrefix})`
              : `${ctx.toolCall.name}(${ctx.failureClass ?? 'error'})`;

            // Record failure trace for micro-loop recovery detection
            const list = recentFailures.get(ctx.sessionId) ?? [];
            list.push({
              workspaceHash: wsHash,
              runId: ctx.runId,
              command: ctx.toolCall.arguments.command,
              toolName: ctx.toolCall.name,
              commandPrefix: cmdPrefix,
              failureClass: ctx.failureClass ?? 'execution_error',
              errorSignature: errSig,
              avoidSummary,
            });
            recentFailures.set(ctx.sessionId, list.slice(-10));

            // Match existing active card by error signature and queue 1-shot hint for next step
            const activeCards = store.evolution.listImmunityCards({
              workspaceHash: wsHash,
              toolName: ctx.toolCall.name,
              status: 'active',
            });
            const matched = activeCards.find(
              (c) => (!c.expiresAt || Date.parse(c.expiresAt) > Date.now()) && c.errorPattern && errSig.toLowerCase().includes(c.errorPattern.toLowerCase().slice(0, 48)),
            );
            if (matched) {
              matched.hits += 1;
              matched.expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
              matched.updatedAt = now;
              saveCard(matched);
              lastInjectedCardBySession.set(ctx.sessionId, {
                cardId: matched.id,
                toolName: ctx.toolCall.name,
              });
              const hints = pendingHintsBySession.get(ctx.sessionId) ?? [];
              hints.push({
                cardId: matched.id,
                text: `[踩坑免疫] 命中已知错误模式，建议：${matched.recommendedFix}`.slice(0, 120),
              });
              pendingHintsBySession.set(ctx.sessionId, hints);
            }
            return;
          }

          // Tool SUCCEEDED: check if this recovers a recent failure on the same tool -> distill/confirm card!
          lastInjectedCardBySession.delete(ctx.sessionId);
          const failures = recentFailures.get(ctx.sessionId);
          if (!failures || failures.length === 0) return;
          const idx = failures.findIndex(
            (f) => f.toolName === ctx.toolCall.name && f.workspaceHash === wsHash &&
              f.runId === ctx.runId && f.command === ctx.toolCall.arguments.command,
          );
          if (idx < 0) return;
          const recovered = failures.splice(idx, 1)[0];

          const fixSummary = cmdPrefix
            ? `复核前置条件后再执行 ${cmdPrefix}`
            : `核对路径和参数后调用 ${ctx.toolCall.name}`;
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
          const hints = pendingHintsBySession.get(ctx.sessionId);
          if (!hints || hints.length === 0) return;
          pendingHintsBySession.delete(ctx.sessionId);
          const hintBlock = hints.map((h) => h.text).join('\n');
          return [...ctx.messages, withKnowledge({ role: 'user', content: hintBlock },
            hints.map(h => ({ kind: 'immunity', id: h.cardId, version: 'hint-v1', digest: 'sha256:' + sha256Hex(h.text) })))];
        },
        onRunEnd: ({ sessionId, runId, status, branchId }) => {
          const pending = recoveredByRun.get(runId) ?? [];
          recoveredByRun.delete(runId);
          recentFailures.delete(sessionId);
          lastInjectedCardBySession.delete(sessionId);
          pendingHintsBySession.delete(sessionId);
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
