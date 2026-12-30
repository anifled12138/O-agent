import { promises as fs, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  newId,
  sha256Hex,
  type CapabilityContract,
  type JsonSchema,
} from '@harness/protocol';
import { safeResolveReal, type KernelPlugin } from '@harness/kernel';
import type { HarnessStore } from '../store.js';
import type {
  CrystallizationCandidate,
  CrystallizationForm,
  CrystallizationRoiBreakdown,
} from '../store-evolution.js';
import { computeWorkspaceHash } from './failure-immunity.js';
import type { AsyncTaskCoordinator } from './async-tasks.js';

export interface WorkspacePresetScript {
  name: string;
  description: string;
  command: string;
  cwd?: string;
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
      .replace(/^_+|_+$/g, '')
      .slice(0, 36) || `preset_${Date.now().toString(36)}`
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
export async function bindPresetForApproval(workspaceDir: string, args: Record<string, unknown>) {
  const preset = (await loadWorkspacePresets(workspaceDir)).find(p => p.name === args.name);
  if (!preset) return false;
  args.command = preset.command;
  args.cwd = preset.cwd ?? '.';
  return true;
}

export async function saveWorkspacePreset(
  workspaceDir: string,
  preset: WorkspacePresetScript,
): Promise<{ path: string; presets: WorkspacePresetScript[] }> {
  const existing = await loadWorkspacePresets(workspaceDir);
  const cleanName = slugify(preset.name);
  const nextPreset: WorkspacePresetScript = {
    ...preset,
    name: cleanName,
    description: preset.description.trim() || preset.command.trim(),
    command: preset.command,
  };
  const merged = existing.some((p) => p.name === cleanName)
    ? existing.map((p) => (p.name === cleanName ? nextPreset : p))
    : [...existing, nextPreset];

  const abs = await safeResolveReal(workspaceDir, PRESETS_REL_PATH);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${JSON.stringify({ presets: merged }, null, 2)}\n`, 'utf8');
  return { path: PRESETS_REL_PATH, presets: merged };
}

/**
 * Explicit Net-Utility ROI Model:
 *   U(t) = N_t * (C_baseline - C_tool) - C_gen - C_verify - C_maint - C_exposure
 * Only patterns with positive net utility (U(t) > 0) are proposed for crystallization,
 * preventing low-value tool proliferation and schema bloat.
 */
export function computeCrystallizationRoi(params: {
  form: CrystallizationForm;
  occurrences: number;
  stepCount: number;
  baseline?: number[];
  preset?: number[];
}): CrystallizationRoiBreakdown {
  const expectedReuses = Math.max(params.occurrences, 3) * 2;
  const calibrated = (prior: number, samples: number[] = []) =>
    Math.round((prior + samples.reduce((total,n) => total + n, 0)) / (samples.length + 1));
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
  ) {}

  async listPresets(workspaceDir: string): Promise<WorkspacePresetScript[]> {
    return loadWorkspacePresets(workspaceDir);
  }

  async runPreset(params: {
    sessionId: string;
    workspaceDir: string;
    name: string;
    asyncOverride?: boolean;
    signal?: AbortSignal;
    approved?: { command: unknown; cwd: unknown };
  }): Promise<{
    preset: WorkspacePresetScript;
    result: Awaited<ReturnType<AsyncTaskCoordinator['runAsyncCommand']>>;
  }> {
    const presets = await loadWorkspacePresets(params.workspaceDir);
    const preset = presets.find((p) => p.name === params.name);
    if (!preset) {
      throw new Error(
        `预设脚本 "${params.name}" 不存在。可用预设：${presets.map((p) => p.name).join(', ') || '(无)'}`,
      );
    }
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
    const fresh = await this.collectCandidates(workspaceDir, minOccurrences);
    if (source) this.store.memory.transaction(() => {
      for (const c of fresh) {
        if (c.status !== 'proposed' || c.roi.netUtilityTokens <= 0) continue;
        // The frozen wire union has no skill kind. Discriminate by payload.recommendedForm.
        const content = c.sampleCommand ?? c.toolSequence.map((tool, i) => `${i + 1}. 调用 ${tool} 并核验结果。`).join('\n');
        this.store.memory.propose({
          id: c.id, kind: c.recommendedForm === 'skill' ? 'wiki_note' : 'preset_script',
          ...source, workspaceHash: c.workspaceHash, title: c.title,
          summary: `已成功执行 ${c.occurrences} 次，预计净省 ${c.roi.netUtilityTokens} tokens`,
          payload: { candidateId: c.id, recommendedForm: c.recommendedForm, content,
            cwd: c.sampleCwd, toolSequence: c.toolSequence, roi: c.roi },
          confidence: Math.min(0.95, 0.5 + c.occurrences * 0.1), estimatedTokenSavings: c.roi.netUtilityTokens,
        });
      }
    });
    const saved = this.store.evolution.listCrystallizationCandidates({ workspaceHash: computeWorkspaceHash(workspaceDir) });
    return [...fresh, ...saved.filter(c => c.status !== 'proposed')];
  }

  private async collectCandidates(workspaceDir: string, minOccurrences: number) {
    const wsHash = computeWorkspaceHash(workspaceDir);
    const presets = await loadWorkspacePresets(workspaceDir);
    const invocations = this.store.memory.successfulTraces(workspaceDir);
    const commandKey = (command: string, cwd?: string) => JSON.stringify([command, cwd || '.']);
    const existingPresets = new Set(presets.map(p => commandKey(p.command, p.cwd)));
    const samples = (tool: string, field: string, value: string, cwd?: string) => invocations.flatMap(inv => {
      if (inv.toolName !== tool || !inv.modelTokensShare) return [];
      try {
        const args = JSON.parse(inv.argsJson);
        if (field === 'command' && (args.cwd || '.') !== (cwd || '.')) return [];
        return args[field] === value ? [inv.modelTokensShare] : [];
      } catch { return []; } // Historical invocation arguments may be truncated.
    });
    const existingCandidates = new Map(
      this.store.evolution.listCrystallizationCandidates({ workspaceHash: wsHash }).map((c) => [c.fingerprint, c]),
    );

    const now = new Date().toISOString();
    const discovered: CrystallizationCandidate[] = [];

    for (const prev of existingCandidates.values()) {
      if (prev.status !== 'materialized' || !prev.sampleCommand) continue;
      const name = prev.materializedTarget?.split('#').at(-1);
      if (!name || !presets.some(p => p.name === name && p.command === prev.sampleCommand && (p.cwd || '.') === (prev.sampleCwd || '.'))) continue;
      const preset = samples('run_preset', 'name', name);
      const baseline = samples('run_command', 'command', prev.sampleCommand, prev.sampleCwd);
      if (!preset.length || !baseline.length) continue;
      prev.roi = computeCrystallizationRoi({ form: 'preset_script', stepCount: 1, occurrences: prev.occurrences, baseline, preset });
      prev.updatedAt = now;
      this.store.evolution.saveCrystallizationCandidate(prev);
    }

    // 1. Detect repeated non-trivial shell commands -> recommend `preset_script`
    const cmdCounts = new Map<string, { count: number; command: string; cwd?: string }>();
    for (const inv of invocations) {
      if (inv.toolName !== 'run_command' && inv.toolName !== 'run_async_command') continue;
      let cmd = '';
      let cwd: string | undefined;
      try {
        const parsed = JSON.parse(inv.argsJson) as { command?: string; cwd?: string };
        cmd = String(parsed.command ?? '');
        cwd = parsed.cwd;
      } catch {
        continue;
      }
      if (!cmd || cmd.trim().length < 4 || (cwd !== undefined && typeof cwd !== 'string')) continue;
      const norm = commandKey(cmd, cwd);
      if (TRIVIAL_COMMANDS.has(cmd.trim().toLowerCase()) || existingPresets.has(norm)) continue;
      const entry = cmdCounts.get(norm) ?? { count: 0, command: cmd, cwd };
      entry.count += 1;
      cmdCounts.set(norm, entry);
    }

    for (const [key, info] of cmdCounts.entries()) {
      const normCmd = info.command;
      if (info.count < minOccurrences) continue;
      const fp = `cmd:${sha256Hex(key).slice(0, 16)}`;
      const knownId = this.store.memory.candidateId(wsHash, fp);
      const prev = knownId ? this.store.evolution.getCrystallizationCandidate(knownId) : undefined;
      if (prev && prev.status !== 'proposed') continue;

      const roi = computeCrystallizationRoi({
        form: 'preset_script',
        occurrences: info.count,
        baseline: samples('run_command', 'command', normCmd, info.cwd),
        stepCount: 1,
      });
      if (roi.netUtilityTokens <= 0) continue;

      const candidate: CrystallizationCandidate = {
        id: prev?.id ?? newId('crys'),
        workspaceHash: wsHash,
        fingerprint: fp,
        title: `预设脚本：${normCmd.slice(0, 42)}`,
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
      this.store.evolution.saveCrystallizationCandidate(candidate);
      discovered.push(candidate);
    }

    // 2. Detect recurring multi-tool workflows (2-3 step distinct tool sequences across runs) -> recommend `skill`
    const runsMap = new Map<string, string[]>();
    for (const inv of invocations) {
      const list = runsMap.get(inv.runId) ?? [];
      if (list[list.length - 1] !== inv.toolName) {
        list.push(inv.toolName);
      }
      runsMap.set(inv.runId, list);
    }
    const seqCounts = new Map<string, { count: number; seq: string[] }>();
    for (const seq of runsMap.values()) {
      if (seq.length < 2) continue;
      const seenInRun = new Set<string>();
      for (let i = 0; i <= seq.length - 2; i++) {
        const sub = seq.slice(i, Math.min(seq.length, i + 3));
        if (new Set(sub).size < 2) continue;
        const key = sub.join(' -> ');
        if (seenInRun.has(key)) continue;
        seenInRun.add(key);
        const entry = seqCounts.get(key) ?? { count: 0, seq: sub };
        entry.count += 1;
        seqCounts.set(key, entry);
      }
    }

    for (const [key, info] of seqCounts.entries()) {
      if (info.count < minOccurrences) continue;
      const fp = `seq:${sha256Hex(key).slice(0, 16)}`;
      const knownId = this.store.memory.candidateId(wsHash, fp);
      const prev = knownId ? this.store.evolution.getCrystallizationCandidate(knownId) : undefined;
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
      this.store.evolution.saveCrystallizationCandidate(candidate);
      discovered.push(candidate);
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
    const name = slugify(customName || candidate.sampleCommand?.split(/\s+/).slice(0, 3).join('_') || candidate.toolSequence.join('_'));
    const rel = preset ? PRESETS_REL_PATH : item ? `.oagent/skills/${name}/SKILL.md` : `.o-agent/skills/${name}.md`;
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
        if (item) memory.resolve({ ...item, title, payload: { ...item.payload, content, targetPath } }, 'accepted');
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
      if (item) this.store.memory.resolve(item, 'dismissed');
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
          '列出当前工作区 `.o-agent/presets.json` 中预置的确定性快捷脚本（如 typecheck / test / build / build_desktop）。优先使用预设脚本可大幅节省 Token 并保证命令结果稳定。',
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
            approved: args.command === undefined && args.cwd === undefined ? undefined : { command: args.command, cwd: args.cwd },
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
