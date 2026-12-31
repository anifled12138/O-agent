import { setImmediate } from 'node:timers/promises';
import { computeDigest, sha256Hex } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { confirmedStep, DomainWikiEngine, MEMORY_REFERENCE_ONLY, redactMemory, reviewRun, selectMemory } from '@harness/wiki';
import { systemPromptFor, type SessionPrefix } from '../compaction.js';
import { appendEntry, buildMarkdownMemoryPrefix, memorySlot, readMemoryFile, rollbackEntry } from '../memory-files.js';
import type { FlushContext } from './context-compactor.js';
import { makeCoreContract, type KernelPlugin } from '@harness/kernel';
import type { PromptContributor } from '../agent-runner.js';
import type { TrackPluginExtensionContext } from './extensions/types.js';
import { registerRunTool } from './meta-tools.js';
import { computeWorkspaceHash, distillationSource, resolveProjectIdentity } from './project-identity.js';
import type { TraceCrystallizerManager } from './trace-crystallizer.js';

// Existing O-Memory host contract for SQLite pins only. Markdown uses its own
// line/byte allowance and never passes through this token filter.
export const L1_CORE_MEMORY_TOKEN_LIMIT = 400;

export function memoryPlugin({ store, runtimeHooks, runtimeKind, dataDir: configuredDir }: TrackPluginExtensionContext): KernelPlugin {
  const dataDir = configuredDir === ':memory:' ? undefined : configuredDir;
  const memory = store.memory;
  return {
    id: 'core:memory', name: '分层记忆与经验审核',
    provides: ['prompt.contributor.memory', ...(dataDir ? ['memory.flushContext'] : [])],
    setup(kernel, scope) {
      if (dataDir) kernel.provideService<FlushContext>(scope, 'memory.flushContext', { dataDir, store });
      const reads = new Map<string, Set<string>>();
      const detach = new Map<string, () => void>();
      function clearReads(runId: string) {
        reads.delete(runId);
        detach.get(runId)?.();
        detach.delete(runId);
      }
      const context = (session: { workspaceDir: string; id: string }) =>
        ({ ...resolveProjectIdentity(session.workspaceDir), sessionId: session.id });
      registerRunTool(kernel, scope, makeCoreContract({
        pluginId: 'core:memory', id: 'core.recall_memory', name: 'recall_memory', effectClass: 'read_only',
        exposure: 'deferred',
        description: '按需查询当前范围内的偏好、事实、决策、避坑和操作流程（SOP）。search 默认返回最多 5 条索引，零召回时无需继续。' +
          'read 按 ids 读取正文、来源和关联并计次。运行完成且验收未失败时，每条已读记忆另记一次成功。' +
          'history 按关键词查归档，或用 asOf 查看当时有效的记忆。' +
          MEMORY_REFERENCE_ONLY,
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['query'],
          properties: {
            query: { type: 'string', description: '检索关键词，按 ID 或时间读取时可传空字符串' },
            hybrid: { type: 'boolean', description: 'search 默认融合 BM25 与本地向量排序，false 使用关键词匹配' },
            mode: { type: 'string', enum: ['search', 'read', 'history'] },
            ids: { type: 'array', items: { type: 'string' }, description: 'read 必填，最多 20 个 ID，每个 1 至 200 字符' },
            asOf: { type: 'string', description: '仅 history，ISO 日期时间' },
            limit: { type: 'integer', description: '1 至 20，默认 5' },
            scope: { type: 'string', enum: ['user', 'project', 'workspace', 'session'] },
          },
        },
      }), async ({ session, hooks, signal }, args, { runId }) => {
        const output = memory.recall(args, context(session));
        if (runId && hooks && hooks === runtimeHooks && output.mode === 'read' && output.items.length) {
          if (!reads.has(runId)) {
            const clear = () => clearReads(runId);
            signal.throwIfAborted();
            signal.addEventListener('abort', clear, { once: true });
            detach.set(runId, () => signal.removeEventListener('abort', clear));
          }
          const ids = reads.get(runId) ?? new Set<string>();
          for (const item of output.items) ids.add(item.id);
          reads.set(runId, ids);
        }
        return { output, summary: `记忆 ${output.mode} / ${output.items.length} 条` };
      });
      registerRunTool(kernel, scope, makeCoreContract({
        // Same workspace write effect class as core.write_file in the shared protocol.
        pluginId: 'core:memory', id: 'core.save_memory', name: 'save_memory', effectClass: 'compensatable',
        exposure: 'deferred', tags: ['memory', 'remember', 'preference', '记住', '偏好', '笔记', 'USER.md', 'MEMORY.md'],
        description: '记住用户明确要求保存的偏好、项目决策或日记。脱敏后追加到 USER.md、MEMORY.md 或 UTC 日记并回读，' +
          '可立即用 recall_memory 检索。用户和项目文件在新会话加载。' + MEMORY_REFERENCE_ONLY,
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['target', 'content'],
          properties: { target: { type: 'string', enum: ['user', 'project', 'daily'] },
            title: { type: 'string' }, section: { type: 'string' }, content: { type: 'string' } },
        },
      }), async ({ session, remoteToolExecutor }, args, { runId }) => {
        const target = memorySlot(args.target);
        if (!dataDir || typeof args.content !== 'string' || !args.content.trim() ||
            [args.title, args.section].some(v => v !== undefined && typeof v !== 'string'))
          throw new Error('需要可用的记忆目录和有效的记忆文本');
        const identity = resolveProjectIdentity(session.workspaceDir);
        const loc = { dataDir, projectId: identity.projectId, workspaceDir: remoteToolExecutor ? undefined : session.workspaceDir };
        const title = redactMemory([args.section, args.title].filter(Boolean).join(' / ').trim() || target);
        const content = redactMemory(args.content);
        const before = readMemoryFile(loc, target);
        let saved: typeof before | undefined;
        try {
          const output = memory.transaction(() => {
            const card = memory.create({
              scope: target === 'user' ? 'user' : 'project',
              kind: target === 'user' ? 'preference' : target === 'project' ? 'decision' : 'fact',
              ...(target !== 'user' && { ...identity, workspaceHash: computeWorkspaceHash(session.workspaceDir) }),
              title, content, tags: [target], sourceSessionId: session.id, sourceRunId: runId,
            });
            const indexed = memory.get(card.id);
            if (indexed?.content !== content || indexed.title !== title) throw new Error('记忆索引回读失败');
            saved = appendEntry(before, title, content);
            return { ok: true, target, filePath: saved.filePath, bytes: saved.bytes, memoryId: card.id };
          });
          return { output, summary: '已保存记忆 ' + output.filePath };
        } catch (error) {
          if (saved) rollbackEntry(before, saved);
          throw error;
        }
      });
      kernel.provideService<PromptContributor>(scope, 'prompt.contributor.memory', ({ session, isRemote }) => {
        const records = memory.list(context(session), undefined, Date.now(), true);
        const { block, overflow, selected } = selectMemory(records, '', L1_CORE_MEMORY_TOKEN_LIMIT, estimateTextTokens);
        if (overflow.length) kernel.events.append({
          taskId: session.id, kind: 'run.guidance',
          payload: { reason: 'pinned_memory_overflow', ids: overflow,
            message: '以下置顶记忆未放入上下文，可用 recall_memory 按 ID 读取：' + overflow.join(', ') },
        });
        // The runner only initializes SQLite-only prefixes. Seed its durable
        // SessionPrefix once for Markdown, leaving later pin revisions in the turn tail.
        const key = 'prompt-prefix:' + session.id;
        const frozen = store.getSetting<(SessionPrefix & { markdown?: string }) | null>(key, null);
        if (frozen) return [frozen.markdown, block].filter(Boolean).join('\n\n') || undefined;
        if (!dataDir || store.runtime.getLatestRun(session.id)) return block;
        let markdown: string | undefined;
        try {
          markdown = buildMarkdownMemoryPrefix({ dataDir, workspaceDir: isRemote ? undefined : session.workspaceDir,
            projectId: context(session).projectId });
        } catch (error) {
          kernel.events.append({ taskId: session.id, kind: 'run.guidance', payload: {
            reason: 'memory_files_unavailable', level: 'warning', message: redactMemory(String(error)),
          } });
          return block;
        }
        if (!markdown) return block;
        const pins = [markdown, block].filter(Boolean).join('\n\n');
        const digest = computeDigest(markdown);
        const prefix = { text: systemPromptFor(session).text + '\n\n' + pins, pins, markdown,
          knowledge: [{ kind: 'note', id: 'memory:markdown', version: digest, digest },
            ...selected.map(m => ({ kind: 'note', id: m.id, version: m.updatedAt, digest: computeDigest([m.title, m.content]) }))] };
        store.setSetting(key, prefix);
        if (computeDigest(store.getSetting(key, null)) !== computeDigest(prefix)) throw new Error('记忆前缀回读失败');
        return pins;
      });

      async function distill(sessionId: string, runId: string, workspaceDir: string, signal: AbortSignal) {
        if (signal.aborted || memory.getPrivacySettings().autoLearnPaused) return;
        const run = store.runtime.getRun(runId);
        if (!run || run.sessionId !== sessionId || run.status !== 'completed' || run.workspaceDir !== workspaceDir ||
            store.getSession(sessionId)?.workspaceDir !== workspaceDir) return;
        const excluded = memory.excludedTurns(runId);
        const calls = store.runtime.listToolInvocationsByRun(runId).filter(c =>
          (!c.turnId || !excluded.has(c.turnId)) && (!c.branchId || c.branchId === 'main'));
        if (!calls.some(confirmedStep)) return;
        const identity = resolveProjectIdentity(workspaceDir);
        if (memory.getPrivacySettings().isolatedProjectIds.includes(identity.projectId)) return;
        memory.consolidate({ ...identity, sessionId });
        const workspaceHash = computeWorkspaceHash(workspaceDir);
        const source = { workspaceHash, sourceSessionId: sessionId, sourceRunId: runId };
        const review = async () => {
          if (!kernel.getService('wiki.lookup')) return;
          const origin = distillationSource(workspaceDir);
          const result = await reviewRun(new DomainWikiEngine(kernel), run, calls, {
            os: process.platform, arch: process.arch, nodeVersion: process.version, runtimeKind,
            installedCapabilitiesDigest: computeDigest(kernel.listActiveCapabilities().map(c => c.digest)),
          });
          if (!result || signal.aborted) return;
          const { entry, content } = result;
          memory.propose({
            ...source, id: 'sop_' + sha256Hex(JSON.stringify([workspaceHash, entry.title, content])),
            kind: 'wiki_note', title: entry.title, summary: content, confidence: entry.confidence,
            payload: { content, tags: [...entry.intentTags, entry.title], entry, ...origin },
          });
        };
        const manager = kernel.getService<TraceCrystallizerManager>('crystallizer.manager');
        const results = await Promise.allSettled([review(), manager?.scanWorkspaceTraces(workspaceDir, 3, source)]);
        for (const result of results) {
          if (result.status === 'rejected' && result.reason !== signal.reason)
            console.error('memory.distillation_failed', runId, result.reason);
        }
      }

      // Yield to foreground work between jobs. Drain accepted work before SQLite closes.
      let tail = Promise.resolve();
      scope.beforeDispose(() => { for (const id of reads.keys()) clearReads(id); return tail; });
      runtimeHooks?.register({
        id: 'plugin:memory', priority: 1000,
        onRunEnd({ sessionId, runId, workspaceDir, status, branchId, verification }) {
          try {
            const used = reads.get(runId);
            if (scope.isDisposed || status !== 'completed') return;
            if (used && verification?.status !== 'failed' && store.runtime.getRun(runId)?.status === 'completed')
              memory.recordVerifiedSuccess([...used]);
          } finally {
            clearReads(runId);
          }
          if (branchId && branchId !== 'main') return;
          const privacy = memory.getPrivacySettings();
          if (privacy.autoLearnPaused) return;
          const { projectId } = resolveProjectIdentity(workspaceDir);
          if (privacy.isolatedProjectIds.includes(projectId)) return;
          const job = memory.trackDistillation(runId, sessionId, projectId);
          tail = tail.then(() => setImmediate()).then(() => distill(sessionId, runId, workspaceDir, job.signal))
            .catch(error => console.error('memory.distillation_failed', runId, error))
            .finally(job.release);
        },
      }, scope);
    },
  };
}
