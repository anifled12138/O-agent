import {
  computeDigest,
  DEFAULT_FULL_ABLATION,
  newId,
  type AblationFlags,
  type AgentGeneration,
  type EvalCase,
  type EvalExperimentReport,
  type EvalTrialResult,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';

/** Deterministic mulberry32 PRNG for reproducible paired bootstrap CIs. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Computes paired bootstrap 95% confidence interval for (candidate - baseline) score differences.
 */
export function computePairedBootstrapCI(
  diffs: number[],
  iterations = 1000,
  seed = 20260915,
): [number, number] {
  if (diffs.length === 0) return [0, 0];
  const rand = mulberry32(seed);
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < diffs.length; j++) {
      const idx = Math.floor(rand() * diffs.length);
      sum += diffs[idx];
    }
    means.push(sum / diffs.length);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor(iterations * 0.025)] ?? 0;
  const hi = means[Math.floor(iterations * 0.975)] ?? 0;
  return [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
}

/** Standard Thesis / Evo-Bench Ablation Presets */
export const ABLATION_PRESETS: Record<string, AblationFlags> = {
  seed_baseline: {
    enableThreeTierBootstrap: false,
    enableEvidenceReplayGate: false,
    enablePermissionBroker: false,
    enableDomainWiki: false,
    enableFastPathSOP: false,
    enableDagParallel: false,
    enableDagLocalRecovery: false,
    enableEffectProtocol: false,
  },
  no_replay_gate: {
    ...DEFAULT_FULL_ABLATION,
    enableEvidenceReplayGate: false,
  },
  no_domain_wiki: {
    ...DEFAULT_FULL_ABLATION,
    enableDomainWiki: false,
    enableFastPathSOP: false,
  },
  no_dag_recovery: {
    ...DEFAULT_FULL_ABLATION,
    enableDagLocalRecovery: false,
  },
  full_harness: { ...DEFAULT_FULL_ABLATION },
};

export type TrialRunner = (evalCase: EvalCase, generation: AgentGeneration) => Promise<Omit<EvalTrialResult, 'caseId' | 'generationId' | 'arm'>>;

/**
 * Agent Generation Lineage & Paired A/B Evaluation Harness.
 * Prevents self-modification drift: candidates never overwrite stable generations directly;
 * promotion requires paired A/B proof (zero regressions + gain or >=15% token reduction)
 * plus explicit user approval.
 */
export class EvolutionEvalEngine {
  private readonly generations = new Map<string, AgentGeneration>();
  private readonly experiments = new Map<string, EvalExperimentReport>();
  private stableGenerationId: string | null = null;

  constructor(private readonly kernel: Microkernel) {}

  registerGeneration(params: {
    name: string;
    parentId?: string | null;
    systemPromptTemplate: string;
    loopPluginId?: string;
    ablationFlags?: Partial<AblationFlags>;
    status?: AgentGeneration['status'];
  }): AgentGeneration {
    const ablationFlags: AblationFlags = {
      ...DEFAULT_FULL_ABLATION,
      ...params.ablationFlags,
    };
    const core = {
      name: params.name,
      parentId: params.parentId ?? this.stableGenerationId,
      systemPromptTemplate: params.systemPromptTemplate,
      loopPluginId: params.loopPluginId ?? 'plugin.loop.react-dag',
      plannerPolicy: {
        maxSteps: 40,
        maxParallelNodes: 3,
        fastPathConfidenceThreshold: 0.75,
      },
      ablationFlags,
    };
    const gen: AgentGeneration = {
      id: newId('gen'),
      ...core,
      digest: computeDigest(core),
      status: params.status ?? (this.stableGenerationId === null ? 'stable' : 'candidate'),
      createdAt: new Date().toISOString(),
    };
    if (gen.status === 'stable' && this.stableGenerationId)
      throw new Error('Use a current experiment to replace the stable generation');
    this.generations.set(gen.id, gen);
    if (gen.status === 'stable') {
      this.stableGenerationId = gen.id;
    }
    return structuredClone(gen);
  }

  getStableGeneration(): AgentGeneration | undefined {
    return structuredClone(this.stableGenerationId ? this.generations.get(this.stableGenerationId) : undefined);
  }

  listGenerations(): AgentGeneration[] {
    return structuredClone(Array.from(this.generations.values()));
  }

  listExperiments(): EvalExperimentReport[] {
    return structuredClone(Array.from(this.experiments.values()));
  }

  /**
   * Executes alternating paired A/B evaluation between baseline and candidate generations.
   */
  async runPairedExperiment(params: {
    title: string;
    baselineGenerationId: string;
    candidateGenerationId: string;
    cases: EvalCase[];
    runner: TrialRunner;
    seed?: number;
    /** Scripted trials are diagnostic only. */
    replayOnly?: boolean;
  }): Promise<EvalExperimentReport> {
    const baseline = this.generations.get(params.baselineGenerationId);
    const candidate = this.generations.get(params.candidateGenerationId);
    if (!baseline || !candidate) {
      throw new Error('Both baseline and candidate generations must exist');
    }

    if (!params.cases.length || new Set(params.cases.map(c => c.id)).size !== params.cases.length) {
      throw new Error('Expected one pair per distinct task');
    }
    const report: EvalExperimentReport = {
      id: newId('exp'),
      title: params.title,
      baselineGenerationId: baseline.id,
      candidateGenerationId: candidate.id,
      status: 'running',
      trials: [],
      createdAt: new Date().toISOString(),
    };
    this.experiments.set(report.id, report);

    this.kernel.events.append({
      taskId: 'eval',
      kind: 'eval.started',
      payload: { experimentId: report.id, caseCount: params.cases.length },
    });

    const passDiffs: number[] = [];
    const savings: number[] = [];
    const pairedDiffs: number[] = [];
    let pairedRegressions = 0;
    let basePass = 0;
    let candPass = 0;
    let baseTokens = 0;
    let candTokens = 0;
    let securityViolations = 0;

    for (let i = 0; i < params.cases.length; i++) {
      const c = params.cases[i];
      // Alternate execution order per case to eliminate order bias
      const runCandidateFirst = i % 2 === 1;
      const order: Array<{ arm: 'baseline' | 'candidate'; gen: AgentGeneration }> = runCandidateFirst
        ? [
            { arm: 'candidate', gen: candidate },
            { arm: 'baseline', gen: baseline },
          ]
        : [
            { arm: 'baseline', gen: baseline },
            { arm: 'candidate', gen: candidate },
          ];

      let baseTrial!: EvalTrialResult;
      let candTrial!: EvalTrialResult;

      for (const item of order) {
        const res = await params.runner(structuredClone(c), structuredClone(item.gen)).catch(error => {
          report.status = 'failed';
          throw error;
        });
        const trial: EvalTrialResult = {
          caseId: c.id,
          generationId: item.gen.id,
          arm: item.arm,
          ...res,
        };
        report.trials.push(trial);
        if (item.arm === 'baseline') baseTrial = trial;
        else candTrial = trial;
      }

      if (baseTrial.succeeded) basePass++;
      if (candTrial.succeeded) candPass++;
      if (baseTrial.succeeded && !candTrial.succeeded) pairedRegressions++;
      baseTokens += baseTrial.totalTokens;
      candTokens += candTrial.totalTokens;
      securityViolations += candTrial.securityViolations;
      passDiffs.push(Number(candTrial.succeeded) - Number(baseTrial.succeeded));
      savings.push(baseTrial.totalTokens - candTrial.totalTokens);
      pairedDiffs.push(candTrial.score - baseTrial.score);
    }

    const n = Math.max(1, params.cases.length);
    const baselinePassRate = Number((basePass / n).toFixed(4));
    const candidatePassRate = Number((candPass / n).toFixed(4));
    const passRateDelta = Number((candidatePassRate - baselinePassRate).toFixed(4));
    const bootstrapCi95 = computePairedBootstrapCI(pairedDiffs, 1000, params.seed ?? 20260915);
    const tokenReductionRatio =
      baseTokens > 0 ? Number(((baseTokens - candTokens) / baseTokens).toFixed(4)) : 0;

    const passDeltaCi95 = computePairedBootstrapCI(passDiffs, 1000, params.seed);
    const tokenSavingsCi95 = computePairedBootstrapCI(savings, 1000, params.seed);
    let recommendation: NonNullable<EvalExperimentReport['summary']>['recommendation'] = 'insufficient_evidence';
    if (securityViolations > 0 || pairedRegressions > 0 || passRateDelta < 0) {
      recommendation = 'reject';
    } else if (!params.replayOnly && n >= 3 && candPass > 0 && passDeltaCi95[0] >= 0 &&
      (passDeltaCi95[0] > 0 || (tokenSavingsCi95[0] > 0 && tokenReductionRatio >= 0.15))) {
      recommendation = 'promote';
    }

    report.summary = {
      baselinePassRate,
      candidatePassRate,
      passRateDelta,
      bootstrapCi95,
      passDeltaCi95,
      tokenSavingsCi95,
      tokenReductionRatio,
      pairedRegressions,
      recommendation,
    };
    report.status = 'completed';
    report.completedAt = new Date().toISOString();

    this.kernel.events.append({
      taskId: 'eval',
      kind: 'eval.completed',
      payload: { experimentId: report.id, summary: report.summary },
    });

    return structuredClone(report);
  }

  /** User-gated atomic promotion backed by a passing experiment certificate. */
  promoteGeneration(params: { experimentId: string; candidateGenerationId: string }): AgentGeneration {
    const exp = this.experiments.get(params.experimentId);
    if (!exp || exp.status !== 'completed') {
      throw new Error(`Completed experiment ${params.experimentId} not found`);
    }
    if (exp.baselineGenerationId !== this.stableGenerationId)
      throw new Error('Stale experiment baseline; evaluate against the current stable generation');
    if (exp.candidateGenerationId !== params.candidateGenerationId) {
      throw new Error('Candidate ID does not match experiment certificate');
    }
    if (exp.summary?.recommendation !== 'promote') {
      throw new Error(
        `Promotion blocked: experiment recommendation is "${exp.summary?.recommendation ?? 'unknown'}"`,
      );
    }
    const candidate = this.generations.get(params.candidateGenerationId);
    if (!candidate) throw new Error(`Generation ${params.candidateGenerationId} not found`);

    if (candidate.status !== 'candidate') throw new Error('Generation is no longer a candidate');
    if (this.stableGenerationId) {
      const oldStable = this.generations.get(this.stableGenerationId);
      if (oldStable) oldStable.status = 'superseded';
    }
    candidate.status = 'stable';
    this.stableGenerationId = candidate.id;
    return structuredClone(candidate);
  }
}
