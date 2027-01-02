import { learningAllowed } from '@harness/wiki';
import { promises as fs, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  newId,
  sha256Hex,
  type CapabilityContract,
  type JsonSchema,
} from '@harness/protocol';
import type { PluginBundleManager } from '../plugin-bundle.js';
import { safeResolveReal, type Microkernel, type KernelPlugin } from '@harness/kernel';
import type { HarnessStore } from '../store.js';
import type {
  CrystallizationCandidate,
  CrystallizationForm,
  CrystallizationRoiBreakdown,
} from '../store-evolution.js';
import { computeWorkspaceHash, resolveProjectIdentity } from './project-identity.js';
import { redactMemory } from '@harness/wiki';
import type { AsyncTaskCoordinator } from './async-tasks.js';

export interface WorkspacePresetScript {
  name: string;
  description: string;
  command: string;
  cwd?: string;
  sourceRevision?: string;
  category?: 'verify' | 'build' | 'package' | 'test' | 'custom';
  async?: boolean;
  waitMsBeforeAsync?: number;
  isDaemon?: boolean;
}

const PRESETS_REL_PATH = '.o-agent/presets.json';

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || `preset_${Date.now().toString(36)}`
  );
}

/**
 * Loads declarative deterministic presets from `<workspace>/.o-agent/presets.json`.
 */
export async function loadWorkspacePresets(workspaceDir: string): Promise<WorkspacePresetScript[]> {
  try {
    const abs = await safeResolveReal(workspaceDir, PRESETS_REL_PATH);
    const raw = await fs.readFile(abs, 'utf8');
    const parsed = JSON.parse(raw) as { presets?: WorkspacePresetScript[] };
    if (!Array.isArray(parsed.presets)) throw new Error('Missing presets array');
    return parsed.presets.filter(
      (p) =>
        p &&
        typeof p.name === 'string' &&
        p.name.trim().length > 0 &&
        typeof p.command === 'string' &&
        p.command.trim().length > 0,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('无法读取 presets.json ' + String(error), { cause: error });
  }
}

/** Resolve the actual command for approval and pin it until the invocation. */
async function activePresets(workspaceDir: string, kernel?: Microkernel) {
  const local: WorkspacePresetScript[] = (await loadWorkspacePresets(workspaceDir)).map(({sourceRevision: _, ...p}) => p);
  const bundles = kernel?.getService<PluginBundleManager>('plugins.bundles')?.listActiveBundlePresets() ?? [];
  for (const preset of bundles) {
    if (!local.some(p => p.name === preset.name)) local.push(preset);
  }
  return local;
}

export async function bindPresetForApproval(workspaceDir: string, args: Record<string, unknown>, kernel?: Microkernel) {
  const preset = (await activePresets(workspaceDir, kernel)).find(p => p.name === args.name);
  if (!preset) return false;
  args.sourceRevision = preset.sourceRevision;
  args.command = preset.command;
  args.cwd = preset.cwd ?? '.';
  return true;
}

/**
 * Explicit Net-Utility ROI Model:
 *   U(t) = N_t * (C_baseline - C_tool) - C_gen - C_verify - C_maint - C_exposure
 * Only patterns with positive net utility (U(t) > 0) are proposed for crystallization,
 * preventing low-value tool proliferation and schema bloat.
 */
type TokenSample = { total: number; length: number };
export function computeCrystallizationRoi(params: {
  form: CrystallizationForm;
  occurrences: number;
  stepCount: number;
  baseline?: number[] | TokenSample;
  preset?: number[] | TokenSample;
}): CrystallizationRoiBreakdown {
  const expectedReuses = Math.max(params.occurrences, 3) * 2;
  const calibrated = (prior: number, samples: number[] | TokenSample = []) =>
    Math.round((prior + (Array.isArray(samples) ? samples.reduce((total,n) => total + n, 0) : samples.total)) / (samples.length + 1));
  const baselineTokensPerUse = calibrated(
    params.form === 'preset_script'
      ? 1400
      : params.form === 'skill'
        ? 900 * Math.max(2, params.stepCount)
        : 2200, params.baseline);
  const crystallizedTokensPerUse =
    calibrated(params.form === 'preset_script' ? 180 : params.form === 'skill' ? 420 : 300, params.preset);
  const generationCostTokens =
    params.form === 'preset_script' ? 400 : params.form === 'skill' ? 1200 : 4500;
  const verificationCostTokens =
    params.form === 'preset_script' ? 300 : params.form === 'skill' ? 500 : 2200;
  const maintenanceCostTokens =
    params.form === 'preset_script' ? 150 : params.form === 'skill' ? 300 : 900;
  const exposureCostTokens =
    params.form === 'preset_script' ? 120 : params.form === 'skill' ? 180 : 600;

  const netUtilityTokens =
    expectedReuses * (baselineTokensPerUse - crystallizedTokensPerUse) -
    generationCostTokens -
    verificationCostTokens -
    maintenanceCostTokens -
    exposureCostTokens;

  return {
    observations: { baseline: params.baseline?.length ?? 0, preset: params.preset?.length ?? 0 },
    expectedReuses,
    baselineTokensPerUse,
    crystallizedTokensPerUse,
    generationCostTokens,
    verificationCostTokens,
    maintenanceCostTokens,
    exposureCostTokens,
    netUtilityTokens,
  };
}

const TRIVIAL_COMMANDS = new Set(['git status', 'git diff', 'ls', 'dir', 'pwd', 'cd']);

/**
 * Iteration 3 Trace-Driven ROI Crystallizer & Preset Runner (`core:trace-crystallizer`).
 * - Executes workspace `.o-agent/presets.json` scripts deterministically with minimal tokens.
 * - Mines durable `tool_invocations` to detect recurring multi-step flows or shell commands.
 * - Evaluates explicit net-utility ROI before proposing `preset_script` or `skill` crystallization.
 */
export class TraceCrystallizerManager {
  constructor(
    private readonly store: HarnessStore,
    private readonly asyncCoordinator: AsyncTaskCoordinator,
    private readonly kernel?: Microkernel,
  ) {}

  async listPresets(workspaceDir: string): Promise<WorkspacePresetScript[]> {
    return activePresets(workspaceDir, this.kernel);
  }

  async runPreset(params: {
    sessionId: string;
    workspaceDir: string;
    name: string;
    asyncOverride?: boolean;
    signal?: AbortSignal;
    approved?: { command: unknown; cwd: unknown; sourceRevision?: unknown };
  }): Promise<{
    preset: WorkspacePresetScript;
    result: Awaited<ReturnType<AsyncTaskCoordinator['runAsyncCommand']>>;
  }> {
    const presets = await this.listPresets(params.workspaceDir);
    const preset = presets.find((p) => p.name === params.name);
    if (!preset) {
      throw new Error(
        `预设脚本 "${params.name}" 不存在。可用预设：${presets.map((p) => p.name).join(', ') || '(无)'}`,
      );
    }
    if (preset.sourceRevision !== params.approved?.sourceRevision) throw Error('插件预设需要通过 run_preset 审批当前版本');
    if (params.approved && (params.approved.command !== preset.command || params.approved.cwd !== (preset.cwd ?? '.')))
      throw new Error('预设内容已变更，请重新审批');
    const sess = this.store.getSession(params.sessionId);
    const useAsync = params.asyncOverride ?? Boolean(preset.async);
    const result = await this.asyncCoordinator.runAsyncCommand({
      sessionId: params.sessionId,
      branchId: sess?.activeBranchId ?? null,
      workspaceDir: params.workspaceDir,
      command: preset.command,
      signal: params.signal,
      cwd: preset.cwd,
      title: `预设 / ${preset.name}`,
      waitMsBeforeAsync: preset.waitMsBeforeAsync ?? (useAsync ? 500 : 12_000),
      isDaemon: Boolean(preset.isDaemon),
    });
    return { preset, result };
  }

  /**
   * Scans real successful `tool_invocations` for a workspace, discovers repeated command patterns
   * and multi-step tool sequences, scores them with the ROI utility formula, and persists positive-ROI
   * crystallization candidates.
   */
  async scanWorkspaceTraces(
    workspaceDir: string,
    minOccurrences = 3,
    source?: { sourceSessionId: string; sourceRunId: string },
  ): Promise<CrystallizationCandidate[]> {
    const projectId = resolveProjectIdentity(workspaceDir).projectId;
    if (source && !learningAllowed(this.store.memory.getPrivacySettings(), projectId)) return [];
    const fresh = await this.collectCandidates(workspaceDir, minOccurrences);
    if (source) this.store.memory.transaction(() => {
      if (!learningAllowed(this.store.memory.getPrivacySettings(), projectId)) return;
      for (const c of fresh) {
        if (c.status !== 'proposed' || c.roi.netUtilityTokens <= 0) continue;
        // The frozen wire union has no skill kind. Discriminate by payload.recommendedForm.
        const content = c.sampleCommand ?? c.toolSequence.map((tool, i) => `${i + 1}. 调用 ${tool} 并核验结果。`).join('\n');
        if (!this.store.memory.item(c.id)) this.store.memory.propose({
          id: c.id, kind: c.recommendedForm === 'skill' ? 'wiki_note' : 'preset_script',
          ...source, workspaceHash: c.workspaceHash, title: c.title,
          summary: `已成功执行 ${c.occurrences} 次，预计净省 ${c.roi.netUtilityTokens} tokens`,
          payload: { candidateId: c.id, recommendedForm: c.recommendedForm, content,
            cwd: c.sampleCwd, toolSequence: c.toolSequence, roi: c.roi },
          confidence: Math.min(0.95, 0.5 + c.occurrences * 0.1), estimatedTokenSavings: c.roi.netUtilityTokens,
        });
        this.store.evolution.activateWorkflow(c, workspaceDir, projectId);
      }
    });
    const saved = this.store.evolution.listCrystallizationCandidates({ workspaceHash: computeWorkspaceHash(workspaceDir) });
    return [...fresh, ...saved.filter(c => c.status !== 'proposed')];
  }

  private async collectCandidates(workspaceDir: string, minOccurrences: number) {
    const wsHash = computeWorkspaceHash(workspaceDir);
    const presets = await loadWorkspacePresets(workspaceDir);
    return this.store.memory.transaction(() => this.mineCandidates(workspaceDir, wsHash, presets, minOccurrences));
  }

  private mineCandidates(workspaceDir: string, wsHash: string, presets: WorkspacePresetScript[], minOccurrences: number) {
    const commandKey = (command: string, cwd?: string) => JSON.stringify([command, cwd || '.']);
    const existingPresets = new Set(presets.map(p => commandKey(p.command, p.cwd)));
    const facts = this.store.evolution.mine(workspaceDir, calls => {
      const patterns = new Map<string, { count: number; tokens: number; samples: number }>();
      const sequence: string[] = [];
      for (const call of calls) {
        if (sequence.at(-1) !== call.tool) sequence.push(call.tool);
        if (!['run_command', 'run_async_command', 'run_preset'].includes(call.tool)) continue;
        let args;
        try { args = JSON.parse(call.args); }
        catch { continue; } // Legacy truncated arguments cannot establish a command identity.
        const preset = call.tool === 'run_preset';
        const value = preset ? args?.name : args?.command;
        if (typeof value !== 'string' || !value.trim() || (args.cwd != null && typeof args.cwd !== 'string')) continue;
        const key = JSON.stringify(preset ? ['preset', value] : ['cmd', value, args.cwd || '.']);
        if (redactMemory(key) !== key || key.includes('[redacted]')) continue;
        const fact = patterns.get(key) ?? { count: 0, tokens: 0, samples: 0 };
        fact.count++;
        if (call.share && call.tool !== 'run_async_command') {
          fact.tokens += call.share;
          fact.samples++;
        }
        patterns.set(key, fact);
      }
      // Count each full workflow and each transition once per run.
      if (sequence.length > 1) patterns.set(JSON.stringify(['seq', ...sequence]), { count: 1, tokens: 0, samples: 0 });
      for (const [i, tool] of sequence.entries()) {
        if (i) patterns.set(JSON.stringify(['seq', sequence[i - 1], tool]), { count: 1, tokens: 0, samples: 0 });
      }
      return patterns;
    });
    const cmdCounts = new Map<string, { count: number; command: string; cwd?: string }>();
    const seqCounts = new Map<string, { count: number; seq: string[] }>();
    const observations = new Map<string, TokenSample>();
    for (const row of facts) {
      const [kind, ...values] = JSON.parse(String(row.pattern)) as string[];
      const count = Number(row.occurrences);
      observations.set(String(row.pattern), { total: Number(row.tokens), length: Number(row.samples) });
      if (kind === 'seq') seqCounts.set(values.join(' -> '), { count, seq: values });
      if (kind !== 'cmd') continue;
      const [command, cwd] = values;
      const key = commandKey(command, cwd);
      if (!TRIVIAL_COMMANDS.has(command.trim().toLowerCase()) && !existingPresets.has(key))
        cmdCounts.set(key, { count, command, cwd: cwd === '.' ? undefined : cwd });
    }
    const samples = (...key: string[]) => observations.get(JSON.stringify(key)) ?? { total: 0, length: 0 };
    const existingCandidates = new Map(
      this.store.evolution.listCrystallizationCandidates({ workspaceHash: wsHash }).map((c) => [c.fingerprint, c]),
    );

    // Preserve existing unique keys and dismissals from the legacy 16-hex SQLite format.
    const patternId = (kind: string, key: string) => {
      const hash = sha256Hex(key);
      const legacy = kind + ':' + hash.slice(0, 16);
      return existingCandidates.has(legacy) ? legacy : kind + ':' + hash;
    };
    const now = new Date().toISOString();
    const discovered: CrystallizationCandidate[] = [];

    for (const prev of existingCandidates.values()) {
      if (prev.status !== 'materialized' || !prev.sampleCommand) continue;
      const name = prev.materializedTarget?.split('#').at(-1);
      if (!name || !presets.some(p => p.name === name && p.command === prev.sampleCommand && (p.cwd || '.') === (prev.sampleCwd || '.'))) continue;
      const preset = samples('preset', name);
      const baseline = samples('cmd', prev.sampleCommand, prev.sampleCwd || '.');
      if (!preset.length || !baseline.length) continue;
      const roi = computeCrystallizationRoi({ form: 'preset_script', stepCount: 1, occurrences: prev.occurrences, baseline, preset });
      if (JSON.stringify(roi) === JSON.stringify(prev.roi)) continue;
      prev.roi = roi;
      prev.updatedAt = now;
      this.store.evolution.saveCrystallizationCandidate(prev);
      if (JSON.stringify(this.store.evolution.getCrystallizationCandidate(prev.id)?.roi) !== JSON.stringify(roi))
        throw new Error('Preset ROI readback failed');
    }

    for (const [key, info] of cmdCounts.entries()) {
      const normCmd = info.command;
      if (info.count < minOccurrences) continue;
      const fp = patternId('cmd', key);
      const prev = existingCandidates.get(fp);
      if (prev && prev.status !== 'proposed') continue;

      const roi = computeCrystallizationRoi({
        form: 'preset_script',
        occurrences: info.count,
        baseline: samples('cmd', normCmd, info.cwd || '.'),
        stepCount: 1,
      });
      if (roi.netUtilityTokens <= 0) continue;

      const candidate: CrystallizationCandidate = {
        id: prev?.id ?? newId('crys'),
        workspaceHash: wsHash,
        fingerprint: fp,
        title: `预设脚本：${normCmd}`,
        recommendedForm: 'preset_script',
        occurrences: info.count,
        sampleCommand: normCmd,
        sampleCwd: info.cwd,
        toolSequence: ['run_command'],
        roi,
        status: prev?.status ?? 'proposed',
        materializedTarget: prev?.materializedTarget,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      };
      if (!prev || prev.occurrences !== candidate.occurrences || JSON.stringify(prev.roi) !== JSON.stringify(roi))
        this.store.evolution.saveCrystallizationCandidate(candidate);
      const saved = this.store.evolution.getCrystallizationCandidate(candidate.id);
      if (saved?.occurrences !== candidate.occurrences || JSON.stringify(saved.roi) !== JSON.stringify(roi)) throw new Error('Candidate readback failed');
      discovered.push(saved);
    }

    for (const [key, info] of seqCounts.entries()) {
      if (info.count < minOccurrences) continue;
      const fp = patternId('seq', key);
      const prev = existingCandidates.get(fp);
      if (prev && prev.status !== 'proposed') continue;

      const roi = computeCrystallizationRoi({
        form: 'skill',
        occurrences: info.count,
        stepCount: info.seq.length,
      });
      if (roi.netUtilityTokens <= 0) continue;

      const candidate: CrystallizationCandidate = {
        id: prev?.id ?? newId('crys'),
        workspaceHash: wsHash,
        fingerprint: fp,
        title: `复用工作流 Skill：${key}`,
        recommendedForm: 'skill',
        occurrences: info.count,
        toolSequence: info.seq,
        roi,
        status: prev?.status ?? 'proposed',
        materializedTarget: prev?.materializedTarget,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      };
      if (!prev || prev.occurrences !== candidate.occurrences || JSON.stringify(prev.roi) !== JSON.stringify(roi))
        this.store.evolution.saveCrystallizationCandidate(candidate);
      const saved = this.store.evolution.getCrystallizationCandidate(candidate.id);
      if (saved?.occurrences !== candidate.occurrences || JSON.stringify(saved.roi) !== JSON.stringify(roi)) throw new Error('Candidate readback failed');
      discovered.push(saved);
    }

    return discovered;
  }

  /**
   * Materializes a positive-ROI candidate into a real durable artifact:
   * - `preset_script` -> saved to `<workspace>/.o-agent/presets.json`
   * - `skill` -> inbox decisions use the runtime-discovered .oagent/skills/<slug>/SKILL.md
   */
  async materializeCandidate(
    candidateId: string,
    workspaceDir: string,
    customName?: string,
    editedContent?: string,
  ): Promise<{ candidate: CrystallizationCandidate; targetPath: string }> {
    const saved = this.store.evolution.getCrystallizationCandidate(candidateId);
    if (!saved || saved.workspaceHash !== computeWorkspaceHash(workspaceDir) || saved.status !== 'proposed')
      throw new Error('工作区没有该待提炼候选');
    const fresh = await this.collectCandidates(workspaceDir, saved.occurrences);
    const candidate = fresh.find(c => c.id === candidateId && c.status === 'proposed');
    if (!candidate) throw new Error('有效执行证据已变化，请重新扫描轨迹');

    const memory = this.store.memory;
    const item = memory.item(candidateId);
    const preset = candidate.recommendedForm === 'preset_script';
    const name = slugify(customName || candidate.sampleCommand || candidate.toolSequence.join('_'));
    const rel = preset ? PRESETS_REL_PATH : `.oagent/skills/${name}/SKILL.md`;
    const abs = await safeResolveReal(workspaceDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const targetPath = preset ? `${rel}#${name}` : rel;
    const title = customName || candidate.title;
    const content = editedContent ?? candidate.sampleCommand ?? candidate.toolSequence
      .map((tool, i) => `${i + 1}. 调用 ${tool} 并核验结果。`).join('\n');
    // Keep publication and SQL decision in one event-loop turn. Never overwrite another skill or preset.
    const previous = existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
    let next: string;
    if (preset) {
      const doc = previous === undefined ? { presets: [] } : JSON.parse(previous);
      if (!Array.isArray(doc.presets) || doc.presets.some((p: WorkspacePresetScript) => p.name === name)) {
        throw new Error('预设文件格式错误或名称已存在');
      }
      doc.presets.push({ name, description: title, command: content, cwd: candidate.sampleCwd, category: 'custom' });
      next = JSON.stringify(doc, null, 2) + '\n';
    } else {
      if (previous !== undefined) throw new Error('同名技能已存在');
      next = `---\nname: ${name}\ndescription: ${title.replace(/[\r\n]/g, ' ')}\n---\n\n${content}\n`;
    }
    const tmp = abs + '.' + newId('staged');
    let published = false;
    try {
      return memory.transaction(() => {
        if (this.store.evolution.getCrystallizationCandidate(candidateId)?.status !== 'proposed')
          throw new Error('候选已处理');
        writeFileSync(tmp, next, { flag: 'wx' });
        renameSync(tmp, abs);
        published = true;
        if (readFileSync(abs, 'utf8') !== next) throw new Error('写入后校验失败');
        candidate.title = title;
        candidate.status = 'materialized';
        candidate.materializedTarget = targetPath;
        candidate.updatedAt = new Date().toISOString();
        this.store.evolution.saveCrystallizationCandidate(candidate);
        const verified = this.store.evolution.getCrystallizationCandidate(candidateId);
        if (verified?.materializedTarget !== targetPath) throw new Error('候选未转正');
        if (item?.status === 'pending') memory.resolve({ ...item, title, payload: { ...item.payload, content, targetPath } }, 'accepted');
        return { candidate: verified, targetPath };
      });
    } catch (error) {
      if (published) {
        if (previous === undefined) unlinkSync(abs);
        else writeFileSync(abs, previous);
      }
      throw error;
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
    }
  }

  dismissCandidate(candidateId: string): CrystallizationCandidate {
    return this.store.memory.transaction(() => {
      const candidate = this.store.evolution.getCrystallizationCandidate(candidateId);
      if (candidate?.status !== 'proposed') throw new Error('没有待处理的结晶候选');
      candidate.status = 'dismissed';
      candidate.updatedAt = new Date().toISOString();
      this.store.evolution.saveCrystallizationCandidate(candidate);
      const item = this.store.memory.item(candidateId);
      if (item?.status === 'pending') this.store.memory.resolve(item, 'dismissed');
      const saved = this.store.evolution.getCrystallizationCandidate(candidateId);
      if (saved?.status !== 'dismissed') throw new Error('忽略失败');
      return saved;
    });
  }
}

function makePresetContract(
  id: string,
  name: string,
  description: string,
  effectClass: CapabilityContract['effectClass'],
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id,
    name,
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id, name, properties, required }),
    runtimeScope: 'portable',
    effectClass,
    description,
    tags: ['core', 'presets', 'crystallizer'],
    inputSchema: { type: 'object', properties, required },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: ['.'],
      fsWritePaths: ['.o-agent', '.o-artifacts'],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 256,
      timeoutMs: 30_000,
    },
    status: 'active',
    evidenceCount: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export function createTraceCrystallizerPlugin(manager: TraceCrystallizerManager): KernelPlugin {
  return {
    id: 'core:trace-crystallizer',
    name: '预设脚本与轨迹 ROI 结晶引擎',
    requires: ['core:async-tasks', 'service:async.coordinator'],
    provides: ['crystallizer.manager'],
    setup(kernel, scope) {
      kernel.provideService(scope, 'crystallizer.manager', manager);
      kernel.registerScopedCapability(
        scope,
        makePresetContract(
          'core.presets.list',
          'list_presets',
          '列出已挂载插件和当前工作区 `.o-agent/presets.json` 中预置的确定性快捷脚本（如 typecheck / test / build / build_desktop）。优先使用预设脚本可大幅节省 Token 并保证命令结果稳定。',
          'read_only',
          {},
          [],
        ),
        async (_args, ctx) => {
          const presets = await manager.listPresets(ctx.workspaceDir);
          return {
            output: { count: presets.length, presets },
            summary: `发现 ${presets.length} 个工作区预设脚本`,
          };
        },
      );

      kernel.registerScopedCapability(
        scope,
        makePresetContract(
          'core.presets.run',
          'run_preset',
          '按名称一键执行工作区预设脚本（支持同步或自动转后台异步唤醒），无需手写拼装长 Shell 命令。',
          'irreversible',
          {
            name: { type: 'string', description: '预设脚本名称（先通过 list_presets 查看）' },
            async: { type: 'boolean', description: '可选：强制设为 true 立即转后台并在完成后唤醒' },
          },
          ['name'],
        ),
        async (args, ctx) => {
          const { preset, result } = await manager.runPreset({
            sessionId: ctx.sessionId ?? ctx.taskId,
            workspaceDir: ctx.workspaceDir,
            signal: ctx.signal,
            name: String(args.name ?? ''),
            approved: args.command === undefined && args.cwd === undefined ? undefined : { command: args.command, cwd: args.cwd, sourceRevision: args.sourceRevision },
            asyncOverride: args.async !== undefined ? Boolean(args.async) : undefined,
          });
          return {
            output: { preset: preset.name, ...result },
            summary: result.backgrounded
              ? `预设「${preset.name}」已转后台运行 (${result.taskId})`
              : `预设「${preset.name}」执行完毕 (exitCode=${result.exitCode ?? 'unknown'})`,
          };
        },
      );
    },
  };
}
