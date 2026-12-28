import path from 'node:path';
import { newId, sha256Hex, type RuntimeFailureClass } from '@harness/protocol';
import type { KernelPlugin } from '@harness/kernel';
import type { RuntimeHookRegistry } from '@harness/runtime';
import type { HarnessStore } from '../store.js';
import type { ImmunityCard } from '../store-evolution.js';

export function computeWorkspaceHash(workspaceDir: string): string {
  const normalized = path.resolve(workspaceDir).toLowerCase();
  return sha256Hex(normalized).slice(0, 16);
}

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
 *   requires >= 2 confirmations (or explicit approval) to become `active`, preventing single-fluke bans.
 * - On matching execution fingerprint/error, injects a single concise (<=100 char) hint.
 * - Automatically degrades cards to `deprecated` when counterexamples (false positives) occur.
 */
export function createFailureImmunityPlugin(params: {
  store: HarnessStore;
  hooks: RuntimeHookRegistry;
}): KernelPlugin {
  const { store, hooks } = params;
  const recentFailures = new Map<string, PendingFailureTrace[]>();
  const pendingHintsBySession = new Map<string, Array<{ cardId: string; text: string }>>();
  const lastInjectedCardBySession = new Map<string, { cardId: string; toolName: string }>();

  return {
    id: 'core:failure-immunity',
    name: '零常驻 Token 踩坑免疫库',
    setup(_kernel, scope) {
      const unregister = hooks.register({
        id: 'plugin:failure-immunity',
        priority: 45,
        failClosed: false,
        beforeToolCall: (ctx) => {
          const wsHash = computeWorkspaceHash(ctx.workspaceDir);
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
            matched.updatedAt = new Date().toISOString();
            store.evolution.saveImmunityCard(matched);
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
          const wsHash = computeWorkspaceHash(ctx.workspaceDir);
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
                if (card.falsePositives >= 2 || card.confidence < 0.35) {
                  card.status = 'deprecated';
                }
                card.updatedAt = now;
                store.evolution.saveImmunityCard(card);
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
              (c) => c.errorPattern && errSig.toLowerCase().includes(c.errorPattern.toLowerCase().slice(0, 48)),
            );
            if (matched) {
              matched.hits += 1;
              matched.updatedAt = now;
              store.evolution.saveImmunityCard(matched);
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
            ? `改用 ${cmdPrefix}`
            : `检查前置条件后使用合法参数调用 ${ctx.toolCall.name}`;

          const existing = store.evolution
            .listImmunityCards({ workspaceHash: wsHash, toolName: ctx.toolCall.name })
            .find((c) => c.errorPattern === recovered.errorSignature && c.status !== 'deprecated');

          if (existing) {
            existing.confirmations += 1;
            existing.confidence = Number(Math.min(0.95, existing.confidence + 0.2).toFixed(2));
            existing.recommendedFix = fixSummary;
            if (existing.confirmations >= 2 && existing.status === 'candidate') {
              existing.status = 'active';
            }
            existing.updatedAt = now;
            store.evolution.saveImmunityCard(existing);
          } else {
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
            store.evolution.saveImmunityCard(card);
          }
        },
        rebuildContext: (ctx) => {
          const hints = pendingHintsBySession.get(ctx.sessionId);
          if (!hints || hints.length === 0) return;
          pendingHintsBySession.delete(ctx.sessionId);
          const hintBlock = hints.map((h) => h.text).join('\n');
          // Attach concise immunity hint only to the latest message without altering historical prefix!
          const next = [...ctx.messages];
          const last = next[next.length - 1];
          if (last && (last.role === 'tool' || last.role === 'user')) {
            next[next.length - 1] = {
              ...last,
              content: `${last.content}\n\n${hintBlock}`,
            };
            return next;
          }
          return next;
        },
      });

      scope.effect('unregister-failure-immunity-hook', () => {
        unregister();
        recentFailures.clear();
        pendingHintsBySession.clear();
        lastInjectedCardBySession.clear();
      });
    },
  };
}
