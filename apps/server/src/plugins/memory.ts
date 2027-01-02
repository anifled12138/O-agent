import { setImmediate } from 'node:timers/promises';
import { computeDigest, sha256Hex } from '@harness/protocol';
import { estimateTextTokens } from '@harness/runtime';
import { learningAllowed, confirmedStep, DomainWikiEngine, MEMORY_REFERENCE_ONLY, redactMemory, reviewRun, selectMemory } from '@harness/wiki';
import { systemPromptFor, type SessionPrefix } from '../compaction.js';
import { appendEntry, buildMarkdownMemoryPrefix, memorySlot, readMemoryFile, readPersonalFiles, rollbackEntry } from '../memory-files.js';
import { applyPreference, canLearn, classifiedPreference, isPreferenceStatement, labels, preferenceChange,
  type LearnPreference } from './personal-memory.js';
import { interactionObserver, nominate, type ObserveInteraction } from './interaction-learning.js';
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
export type DecisionMemory = (session: import('../store.js').ChatSession, query: string, remaining: number) =>
  Pick<ReturnType<typeof selectMemory>, 'block' | 'selected'> | undefined;

export function memoryPlugin({ store, runtimeHooks, runtimeKind, dataDir: configuredDir }: TrackPluginExtensionContext): KernelPlugin {
  const dataDir = configuredDir === ':memory:' ? undefined : configuredDir;
  const memory = store.memory;
  return {
    id: 'core:memory', name: '分层记忆与经验审核',
    provides: ['prompt.contributor.memory', 'memory.learnPreference', 'memory.observeInteraction', 'memory.forDecision',
      ...(dataDir ? ['memory.flushContext'] : [])],
    setup(kernel, scope) {
      kernel.provideService<LearnPreference>(scope, 'memory.learnPreference', (session, runId, text) => {
        const change = preferenceChange(text);
        if (!change) {
          if (isPreferenceStatement(text) && canLearn(memory, session))
            return '仅当用户明确表达长期交流偏好时，可用 tool_search 找到 save_memory，按 preference 归类并提交完整原文。临时要求与引用不要保存。';
          return;
        }
        const saved = applyPreference(memory, session, runId, change);
        if (saved) return '已核实本轮个人偏好，无需再次保存。';
        if (!change.content && !memory.personalPreferences('personal.' + change.key).length)
          return '已核实该主题没有对话偏好卡。手写文件和聊天记录未修改。';
        return '隐私设置禁止本次偏好更新，请勿另行写入。';
      });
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
          '可立即用 recall_memory 检索。用户文件下一轮生效，项目文件在新会话加载。' +
          '明确长期交流偏好使用 target=user 和 preference，content 必须是本轮完整原文。按主题替代旧卡，不写文件。' +
          '仅提名具体选择或纠偏时用 observation，target=user，content 为用户本轮原文，title 是跨场景稳定主题，section 是本次独立决策对象。不会直接写入偏好。' + MEMORY_REFERENCE_ONLY,
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['target', 'content'],
          properties: { target: { type: 'string', enum: ['user', 'project', 'daily'] },
            observation: { type: 'string', enum: ['choice', 'correction', 'misapplied'],
              description: '用户选择、纠偏、指出上轮使用了不相关推测。重试不算新决策。' },
            preference: { type: 'string', enum: Object.keys(labels), description: JSON.stringify(labels) },
            title: { type: 'string' }, section: { type: 'string' }, content: { type: 'string' } },
        },
      }), async (run, args, { runId }) => {
        const { session, remoteToolExecutor, directChat, userContent } = run;
        if (args.observation !== undefined) {
          if (!directChat || !runId || remoteToolExecutor || run.parentRunId || run.initialGuidance || run.inboxIds?.length ||
              run.attachments?.length || run.interactionSignal || !canLearn(memory, session))
            throw new Error('当前回合不能提名偏好证据');
          run.interactionSignal = nominate(userContent, args);
          return { output: { status: 'nominated' }, summary: '已提名本轮选择，尚未记为长期偏好' };
        }
        const target = memorySlot(args.target);
        if (target === 'soul') throw new Error('协作方式文件仅允许用户维护');
        const explicit = directChat && target === 'user' ? preferenceChange(userContent) : undefined;
        if (explicit || args.preference !== undefined) {
          if (!directChat || !runId || target !== 'user') throw new Error('仅限用户本人直接对话');
          if (!canLearn(memory, session)) throw new Error('当前隐私设置不允许学习偏好');
          const change = explicit ?? classifiedPreference(userContent, args.preference, args.content);
          if (!change.content) throw new Error('遗忘请求不可写回');
          // An old tool call must not reapply a preference corrected in a concurrent chat.
          const saved = explicit
            ? memory.personalPreferences('personal.' + change.key).find(m =>
              m.enabled && m.status === 'active' && m.content === change.content)
            : applyPreference(memory, session, runId, change);
          if (!saved) throw new Error('当前偏好已变化，请勿重复写入');
          return { output: { ok: true, memoryId: saved.id, content: saved.content }, summary: '已核实个人偏好：' + saved.title };
        }
        if (target === 'user' && directChat && isPreferenceStatement(userContent))
          throw new Error('长期交流偏好应使用 preference 字段，不要追加到 USER.md');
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
      kernel.provideService<DecisionMemory>(scope, 'memory.forDecision', (session, query, remaining) => {
        if (memory.getPrivacySettings().isolatedProjectIds.includes(resolveProjectIdentity(session.workspaceDir).projectId))
          return;
        const options = memory.interactionCandidates(query);
        if (!options.length) return;
        const { block, selected } = selectMemory(options.map(card => ({ ...card, inference: undefined, pinned: true })),
          '', remaining, estimateTextTokens);
        if (block) return { block, selected };
      });
      kernel.provideService<PromptContributor>(scope, 'prompt.contributor.memory', ({ session, isRemote }) => {
        const records = memory.list(context(session), undefined, Date.now(), true);
        const { block, overflow, selected } = selectMemory(records, '', L1_CORE_MEMORY_TOKEN_LIMIT, estimateTextTokens);
        if (overflow.length) kernel.events.append({
          taskId: session.id, kind: 'run.guidance',
          payload: { reason: 'pinned_memory_overflow', ids: overflow,
            message: '以下置顶记忆未放入上下文，可用 recall_memory 按 ID 读取：' + overflow.join(', ') },
        });
        // Project notes remain a session snapshot. A personal edit or revocation is
        // an explicit cache boundary, including for pre-upgrade sessions.
        const key = 'prompt-prefix:' + session.id;
        const frozen = store.getSetting<(SessionPrefix & { markdown?: string; personalRevision?: string }) | null>(key, null);
        const userPins = selected.filter(m => m.scope === 'user').map(m => [m.id, m.title, m.content]);
        if (!dataDir && !userPins.length && !frozen?.personalRevision) return block;
        const loc = dataDir ? { dataDir, workspaceDir: isRemote ? undefined : session.workspaceDir,
          projectId: context(session).projectId } : undefined;
        let markdown: string | undefined;
        let personalRevision: string;
        try {
          const personal = loc && readPersonalFiles(loc);
          personalRevision = computeDigest([personal?.map(file => file.content), userPins]);
          if (frozen?.personalRevision === personalRevision)
            return [frozen.markdown, block].filter(Boolean).join('\n\n') || undefined;
          if (loc) markdown = buildMarkdownMemoryPrefix(loc, personal);
        } catch (error) {
          kernel.events.append({ taskId: session.id, kind: 'run.guidance', payload: {
            reason: 'memory_files_unavailable', level: 'warning', message: redactMemory(String(error)),
          } });
          personalRevision = 'unavailable';
        }
        const pins = [markdown, block].filter(Boolean).join('\n\n') || undefined;
        const digest = markdown && computeDigest(markdown);
        const base = systemPromptFor(session);
        const prefix = { text: pins ? base.text + '\n\n' + pins : base.text, pins, markdown, personalRevision,
          knowledge: [...(digest ? [{ kind: 'note', id: 'memory:markdown', version: digest, digest }] : []),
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
        if (!learningAllowed(memory.getPrivacySettings(), identity.projectId)) return;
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
          if (!result || signal.aborted || !learningAllowed(memory.getPrivacySettings(), identity.projectId)) return;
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
      let reviews = Promise.resolve();
      const learner = interactionObserver(store,
        work => { reviews = reviews.then(() => setImmediate()).then(work); },
        (sessionId, runId, usage) => kernel.events.append({ taskId: sessionId, kind: 'run.guidance',
          payload: usage ? { reason: 'personal_review_usage', runId, usage } :
            { reason: 'personal_review_failed', runId, level: 'warning', message: '无法核实偏好，跳过本次学习' } }));
      kernel.provideService<ObserveInteraction>(scope, 'memory.observeInteraction', learner.observe);
      scope.beforeDispose(async () => {
        learner.close();
        for (const id of reads.keys()) clearReads(id);
        await Promise.all([tail, reviews]);
      });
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
          if (!learningAllowed(privacy, projectId)) return;
          const job = memory.trackDistillation(runId, sessionId, projectId);
          tail = tail.then(() => setImmediate()).then(() => distill(sessionId, runId, workspaceDir, job.signal))
            .catch(error => console.error('memory.distillation_failed', runId, error))
            .finally(job.release);
        },
      }, scope);
    },
  };
}
