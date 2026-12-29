import { setImmediate } from 'node:timers/promises';
import { computeDigest, sha256Hex } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { confirmedStep, DomainWikiEngine, reviewRun, selectMemory } from '@harness/wiki';
import type { KernelPlugin } from '@harness/kernel';
import type { PromptContributor } from '../agent-runner.js';
import type { TrackPluginExtensionContext } from './extensions/types.js';
import { computeWorkspaceHash } from './failure-immunity.js';
import type { TraceCrystallizerManager } from './trace-crystallizer.js';

export const MEMORY_TOKEN_LIMIT = 1024;

export function memoryPlugin({ store, runtimeHooks, runtimeKind }: TrackPluginExtensionContext): KernelPlugin {
  const memory = store.memory;
  return {
    id: 'core:memory', name: '分层记忆与经验审核', provides: ['prompt.contributor.memory'],
    setup(kernel, scope) {
      kernel.provideService<PromptContributor>(scope, 'prompt.contributor.memory', ({ session, userContent }) => {
        const records = memory.list(computeWorkspaceHash(session.workspaceDir), session.id);
        const { block, selected } = selectMemory(records, userContent, MEMORY_TOKEN_LIMIT, estimateTextTokens);
        if (selected.length) memory.hit(selected.map(m => m.id));
        return block;
      });

      async function distill(sessionId: string, runId: string, workspaceDir: string) {
        const run = store.runtime.getRun(runId);
        if (!run || run.sessionId !== sessionId || run.status !== 'completed' || run.workspaceDir !== workspaceDir ||
            store.getSession(sessionId)?.workspaceDir !== workspaceDir) return;
        const excluded = memory.excludedTurns(runId);
        const calls = store.runtime.listToolInvocationsByRun(runId).filter(c =>
          (!c.turnId || !excluded.has(c.turnId)) && (!c.branchId || c.branchId === 'main'));
        if (!calls.some(confirmedStep)) return;
        const workspaceHash = computeWorkspaceHash(workspaceDir);
        const source = { workspaceHash, sourceSessionId: sessionId, sourceRunId: runId };
        const review = async () => {
          if (!kernel.getService('wiki.lookup')) return;
          const result = await reviewRun(new DomainWikiEngine(kernel), run, calls, {
            os: process.platform, arch: process.arch, nodeVersion: process.version, runtimeKind,
            installedCapabilitiesDigest: computeDigest(kernel.listActiveCapabilities().map(c => c.digest)),
          });
          if (!result) return;
          const { entry, content } = result;
          memory.propose({
            ...source, id: 'sop_' + sha256Hex(JSON.stringify([workspaceHash, entry.title, content])),
            kind: 'wiki_note', title: entry.title, summary: content.slice(0, 220), confidence: entry.confidence,
            payload: { content, tags: [...entry.intentTags, entry.title], entry },
          });
        };
        const manager = kernel.getService<TraceCrystallizerManager>('crystallizer.manager');
        const results = await Promise.allSettled([review(), manager?.scanWorkspaceTraces(workspaceDir, 3, source)]);
        for (const result of results) {
          if (result.status === 'rejected') console.error('memory.distillation_failed', runId, result.reason);
        }
      }

      // Yield to foreground work between jobs. Drain accepted work before SQLite closes.
      let tail = Promise.resolve();
      scope.beforeDispose(() => tail);
      runtimeHooks?.register({
        id: 'plugin:memory', priority: 1000,
        onRunEnd({ sessionId, runId, workspaceDir, status, branchId }) {
          if (scope.isDisposed || status !== 'completed' || (branchId && branchId !== 'main')) return;
          tail = tail.then(() => setImmediate()).then(() => distill(sessionId, runId, workspaceDir))
            .catch(error => console.error('memory.distillation_failed', runId, error));
        },
      }, scope);
    },
  };
}
