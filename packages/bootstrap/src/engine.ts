import {
  computeDigest,
  newId,
  type CapabilityContract,
  type CapabilityRuntimeScope,
  type EffectClass,
  type EvidenceSample,
  type HotSwapRecord,
  type JsonSchema,
  type PermissionManifest,
  type ReplayVerificationReport,
} from '@harness/protocol';
import type { KernelPlugin, Microkernel, Scope } from '@harness/kernel';
import {
  auditCapabilitySource,
  HostResourceBroker,
  runBrokeredCapability,
  runPureFragment,
  type BrokerViolationEvent,
} from '@harness/sandbox';

import { capabilityGuidance } from './dedup.js';
import { parseVerifyContract, verifyCapabilityContract, verifyContractSchema, type CapabilityVerifyContract } from './verify.js';

export type BootstrappedCapability = CapabilityContract & { verifyContract?: CapabilityVerifyContract };

export interface ForgeFragmentInput {
  verifyContract?: CapabilityVerifyContract;
  id?: string;
  name: string;
  description: string;
  tags?: string[];
  /** Comparison only. L1 never receives network access. */
  allowedHosts?: string[];
  sourceCode: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  sampleInputs: Array<{ input: Record<string, unknown>; isHoldout?: boolean }>;
  taskId?: string;
  runtimeScope?: CapabilityRuntimeScope;
}

export interface PromoteReleaseInput {
  capabilityId: string;
  version?: string;
  sourceCode?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  effectClass?: EffectClass;
  runtimeScope?: CapabilityRuntimeScope;
  permissions: PermissionManifest;
  approved: boolean;
  taskId?: string;
}

const DEFAULT_L1_PERMISSIONS: PermissionManifest = {
  fsReadPaths: [],
  fsWritePaths: [],
  netHttpsHosts: [],
  secretNames: [],
  trustedCommands: [],
  maxMemoryMb: 64,
  timeoutMs: 3000,
};

/**
 * 3-Tier Progressive Capability Self-Bootstrapping Engine.
 * Drives capabilities along:
 *   L1 Fragment (Ephemeral pure worker, disposable scope)
 *     -> L2 Capsule (Content-addressed + 100% deterministic evidence & holdout replay gate)
 *     -> L3 Release (Declarative PermissionManifest + Zero-Trust Resource Broker + 2PC Atomic Hot-Swap)
 */
export class BootstrapEngine {
  private readonly contracts = new Map<string, BootstrappedCapability>();
  private readonly evidenceByCap = new Map<string, EvidenceSample[]>();
  private readonly l1Scopes = new Map<string, Scope>();
  private readonly replayReports = new Map<string, ReplayVerificationReport[]>();
  private readonly violations: BrokerViolationEvent[] = [];

  constructor(
    private readonly kernel: Microkernel,
    private readonly secretStore: ReadonlyMap<string, string> = new Map(),
  ) {}

  listContracts(): BootstrappedCapability[] {
    return Array.from(this.contracts.values());
  }

  getContract(idOrName: string): BootstrappedCapability | undefined {
    const direct = this.contracts.get(idOrName);
    if (direct) return direct;
    for (const c of this.contracts.values()) {
      if (c.name === idOrName) return c;
    }
    return undefined;
  }

  getEvidence(capabilityId: string): EvidenceSample[] {
    return [...(this.evidenceByCap.get(capabilityId) ?? [])];
  }

  getReplayReports(capabilityId: string): ReplayVerificationReport[] {
    return [...(this.replayReports.get(capabilityId) ?? [])];
  }

  getBrokerViolations(): BrokerViolationEvent[] {
    return [...this.violations];
  }

  /**
   * Stage 1: Forge & mount an L1 Ephemeral Pure-Function Fragment inside a disposable Scope.
   */
  async forgeL1Fragment(input: ForgeFragmentInput): Promise<{
    contract: BootstrappedCapability;
    evidence: EvidenceSample[];
    scope: Scope;
    metadata: ReturnType<typeof capabilityGuidance>;
  }> {
    if (!input.name?.trim()) throw new Error('L1 fragment name must not be blank');
    if (!input.sourceCode?.trim()) throw new Error('L1 fragment sourceCode must not be blank');

    const audit = auditCapabilitySource(input.sourceCode, 'L1_FRAGMENT');
    if (!audit.passed) {
      throw new Error(
        `L1 audit failed: ${audit.issues.map((i) => `${i.rule}@L${i.line ?? 0}: ${i.message}`).join('; ')}`,
      );
    }

    const id = input.id ?? newId('cap');
    const now = new Date().toISOString();
    const digest = computeDigest({
      tier: 'L1_FRAGMENT',
      name: input.name,
      sourceCode: input.sourceCode,
      inputSchema: input.inputSchema,
      outputSchema: input.outputSchema,
    });

    // Execute every sample input in isolated pure worker to collect verified evidence
    const collected: EvidenceSample[] = [];
    for (const sample of input.sampleInputs) {
      const { output, durationMs } = await runPureFragment({
        sourceCode: input.sourceCode,
        input: sample.input,
        inputSchema: input.inputSchema,
        outputSchema: input.outputSchema,
        timeoutMs: DEFAULT_L1_PERMISSIONS.timeoutMs,
        maxMemoryMb: DEFAULT_L1_PERMISSIONS.maxMemoryMb,
      });
      collected.push({
        id: newId('ev'),
        capabilityId: id,
        input: sample.input,
        expectedOutputDigest: computeDigest(output),
        expectedOutputPreview: output,
        isHoldout: Boolean(sample.isHoldout),
        durationMs,
        sourceTaskId: input.taskId ?? 'forge',
        recordedAt: now,
      });
    }

    const verifyContract = input.verifyContract === undefined ? undefined : parseVerifyContract(input.verifyContract);
    const contract: BootstrappedCapability = {
      verifyContract,
      id,
      name: input.name,
      version: '0.1.0-l1',
      tier: 'L1_FRAGMENT',
      digest,
      runtimeScope: input.runtimeScope ?? 'portable',
      effectClass: 'read_only',
      description: input.description,
      tags: input.tags ?? ['bootstrapped', 'l1'],
      inputSchema: input.inputSchema,
      outputSchema: input.outputSchema,
      permissions: { ...DEFAULT_L1_PERMISSIONS },
      status: 'active',
      sourceCode: input.sourceCode,
      evidenceCount: collected.length,
      createdAt: now,
      updatedAt: now,
    };

    if (verifyContract) {
      const report = await verifyCapabilityContract({ ...contract, sourceCode: input.sourceCode }, verifyContract);
      if (!report.ok) throw Error(report.status);
    }

    const active = this.kernel.listActiveCapabilities();
    const metadata = capabilityGuidance({
      ...input, allowedHosts: input.allowedHosts ?? verifyContract?.permissionsScope.allowedHosts,
    }, active);
    // Forging creates a distinct registration. Never retire a mounted tool on a collision.
    if (active.some(c => c.id === id || c.name === contract.name))
      throw new Error('Duplicate capability: choose a distinct ID and name or explicitly upgrade the existing tool');
    const prevScope = this.l1Scopes.get(id);
    if (prevScope) {
      await prevScope.dispose();
    }
    const fragScope = this.kernel.rootScope.fork(`l1:${id}`);
    this.l1Scopes.set(id, fragScope);

    this.kernel.registerScopedCapability(fragScope, contract, async (args) => {
      const { output, durationMs } = await runPureFragment({
        sourceCode: input.sourceCode,
        input: args,
        inputSchema: contract.inputSchema,
        outputSchema: contract.outputSchema,
        timeoutMs: contract.permissions.timeoutMs,
        maxMemoryMb: contract.permissions.maxMemoryMb,
      });
      // Automatically accumulate real successful invocation evidence
      this.recordEvidence(id, {
        id: newId('ev'),
        capabilityId: id,
        input: args,
        expectedOutputDigest: computeDigest(output),
        expectedOutputPreview: output,
        isHoldout: false,
        durationMs,
        sourceTaskId: input.taskId ?? 'runtime',
        recordedAt: new Date().toISOString(),
      });
      return { output, summary: `Executed L1 fragment ${contract.name} (${durationMs}ms)` };
    });

    this.contracts.set(id, contract);
    this.evidenceByCap.set(id, collected);

    this.kernel.events.append({
      taskId: input.taskId ?? 'system',
      kind: 'capability.forged',
      payload: {
        capabilityId: id,
        ...metadata,
        name: contract.name,
        tier: contract.tier,
        digest: contract.digest,
        evidenceCount: collected.length,
      },
    });

    return { contract, evidence: collected, scope: fragScope, metadata };
  }

  /** Dispose an L1 fragment cleanly, automatically unwinding its registration from the microkernel. */
  async disposeL1Fragment(capabilityId: string): Promise<{ disposedCount: number }> {
    const scope = this.l1Scopes.get(capabilityId);
    if (!scope) return { disposedCount: 0 };
    this.l1Scopes.delete(capabilityId);
    const res = await scope.dispose();
    const contract = this.contracts.get(capabilityId);
    if (contract && contract.tier === 'L1_FRAGMENT') {
      contract.status = 'revoked';
      contract.updatedAt = new Date().toISOString();
    }
    this.kernel.events.append({
      taskId: 'system',
      kind: 'capability.disposed',
      payload: { capabilityId, disposedCount: res.disposedCount },
    });
    return { disposedCount: res.disposedCount };
  }

  recordEvidence(capabilityId: string, sample: EvidenceSample): void {
    const list = this.evidenceByCap.get(capabilityId) ?? [];
    list.push(sample);
    this.evidenceByCap.set(capabilityId, list);
    const contract = this.contracts.get(capabilityId);
    if (contract) {
      contract.evidenceCount = list.length;
    }
  }

  /**
   * Deterministic Evidence + Holdout Replay Verification Gate.
   * Re-runs every recorded sample (including holdout samples) against a candidate revision
   * and verifies 100% content-addressed output equivalence.
   */
  async verifyReplayEquivalence(params: {
    capabilityId: string;
    candidateSourceCode: string;
    inputSchema: JsonSchema;
    outputSchema: JsonSchema;
  }): Promise<ReplayVerificationReport> {
    const samples = this.evidenceByCap.get(params.capabilityId) ?? [];
    const candidateDigest = computeDigest({
      sourceCode: params.candidateSourceCode,
      inputSchema: params.inputSchema,
      outputSchema: params.outputSchema,
    });
    const failures: Array<{ sampleId: string; reason: string }> = [];
    let passedSamples = 0;
    let holdoutTotal = 0;
    let holdoutPassed = 0;

    for (const sample of samples) {
      if (sample.isHoldout) holdoutTotal++;
      try {
        const { output } = await runPureFragment({
          sourceCode: params.candidateSourceCode,
          input: sample.input,
          inputSchema: params.inputSchema,
          outputSchema: params.outputSchema,
        });
        const actualDigest = computeDigest(output);
        if (actualDigest === sample.expectedOutputDigest) {
          passedSamples++;
          if (sample.isHoldout) holdoutPassed++;
        } else {
          failures.push({
            sampleId: sample.id,
            reason: `Digest mismatch: expected ${sample.expectedOutputDigest}, got ${actualDigest}`,
          });
        }
      } catch (err) {
        failures.push({
          sampleId: sample.id,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const totalSamples = samples.length;
    const consistencyRate = totalSamples === 0 ? 0 : passedSamples / totalSamples;
    const report: ReplayVerificationReport = {
      capabilityId: params.capabilityId,
      candidateDigest,
      totalSamples,
      passedSamples,
      holdoutTotal,
      holdoutPassed,
      consistencyRate,
      passed: totalSamples > 0 && passedSamples === totalSamples,
      failures,
      verifiedAt: new Date().toISOString(),
    };

    const history = this.replayReports.get(params.capabilityId) ?? [];
    history.push(report);
    this.replayReports.set(params.capabilityId, history);

    this.kernel.events.append({
      taskId: 'system',
      kind: 'capability.replayed',
      payload: { ...report },
    });

    return report;
  }

  /**
   * Stage 2: Promote L1 Fragment -> L2 Capsule after passing 100% Evidence Replay Gate,
   * then atomically hot-swap into the Microkernel via 2PC.
   */
  async promoteToCapsule(params: {
    capabilityId: string;
    candidateSourceCode?: string;
    minEvidenceCount?: number;
    enableReplayGate?: boolean;
    taskId?: string;
  }): Promise<{
    contract: BootstrappedCapability;
    replayReport: ReplayVerificationReport;
    hotSwap: HotSwapRecord;
  }> {
    const existing = this.contracts.get(params.capabilityId);
    if (!existing || !existing.sourceCode) {
      throw new Error(`Capability ${params.capabilityId} not found`);
    }
    const sourceCode = params.candidateSourceCode ?? existing.sourceCode;
    const minCount = params.minEvidenceCount ?? 1;
    const evidence = this.evidenceByCap.get(existing.id) ?? [];
    if (evidence.length < minCount) {
      throw new Error(
        `Insufficient evidence for L2 Capsule promotion: have ${evidence.length}, require ${minCount}`,
      );
    }

    // Both replay and the mounted capsule execute in the L1 pure fragment runner.
    const audit = auditCapabilitySource(sourceCode, 'L1_FRAGMENT');
    if (!audit.passed) {
      throw new Error(
        `L2 security audit failed: ${audit.issues.map((i) => `${i.rule}: ${i.message}`).join('; ')}`,
      );
    }

    const replayReport = await this.verifyReplayEquivalence({
      capabilityId: existing.id,
      candidateSourceCode: sourceCode,
      inputSchema: existing.inputSchema,
      outputSchema: existing.outputSchema,
    });

    if ((params.enableReplayGate ?? true) && !replayReport.passed) {
      throw new Error(
        `Evidence replay gate rejected L2 promotion (${replayReport.passedSamples}/${replayReport.totalSamples} passed): ${replayReport.failures.map((f) => f.reason).join('; ')}`,
      );
    }

    const minor = Number(existing.version.split('.')[1]);
    const versionNum = (Number.isSafeInteger(minor) && minor >= 0 ? minor : 0) + 1;
    const now = new Date().toISOString();
    const capsuleContract: BootstrappedCapability = {
      ...existing,
      version: `1.${versionNum}.0-l2`,
      tier: 'L2_CAPSULE',
      sourceCode,
      digest: computeDigest({
        tier: 'L2_CAPSULE',
        name: existing.name,
        version: `1.${versionNum}.0-l2`,
        sourceCode,
        inputSchema: existing.inputSchema,
        outputSchema: existing.outputSchema,
      }),
      status: 'verified',
      evidenceCount: evidence.length,
      updatedAt: now,
    };

    if (capsuleContract.verifyContract) {
      const report = await verifyCapabilityContract({ ...capsuleContract, sourceCode }, capsuleContract.verifyContract);
      if (!report.ok) throw Error(report.status);
    }

    const hotSwap = await this.kernel.hotSwapCapability({
      taskId: params.taskId,
      contract: capsuleContract,
      prepare: async () => ({
        handler: async (args) => {
          const { output, durationMs } = await runPureFragment({
            sourceCode,
            input: args,
            inputSchema: capsuleContract.inputSchema,
            outputSchema: capsuleContract.outputSchema,
            timeoutMs: capsuleContract.permissions.timeoutMs,
            maxMemoryMb: capsuleContract.permissions.maxMemoryMb,
          });
          return { output, summary: `Executed L2 capsule ${capsuleContract.name} (${durationMs}ms)` };
        },
        healthCheck: async () => true,
      }),
    });

    capsuleContract.status = 'active';
    this.contracts.set(capsuleContract.id, capsuleContract);

    this.kernel.events.append({
      taskId: params.taskId ?? 'system',
      kind: 'capability.promoted',
      payload: {
        capabilityId: capsuleContract.id,
        fromTier: existing.tier,
        toTier: 'L2_CAPSULE',
        digest: capsuleContract.digest,
        epoch: hotSwap.toEpoch,
      },
    });

    return { contract: capsuleContract, replayReport, hotSwap };
  }

  /**
   * Stage 3: Promote to L3 Isolated Release with declarative PermissionManifest,
   * Zero-Trust HostResourceBroker enforcement, explicit approval gate, and 2PC Atomic Hot-Swap.
   */
  async promoteToRelease(input: PromoteReleaseInput): Promise<{
    contract: BootstrappedCapability;
    hotSwap: HotSwapRecord;
  }> {
    const existing = this.contracts.get(input.capabilityId);
    if (!existing) {
      throw new Error(`Capability ${input.capabilityId} not found`);
    }
    const sourceCode = input.sourceCode ?? existing.sourceCode;
    if (!sourceCode) {
      throw new Error(`Capability ${input.capabilityId} has no source code`);
    }

    const audit = auditCapabilitySource(sourceCode, 'L3_RELEASE');
    if (!audit.passed) {
      throw new Error(
        `L3 security audit failed: ${audit.issues.map((i) => `${i.rule}: ${i.message}`).join('; ')}`,
      );
    }

    const version = input.version ?? `2.${Date.now().toString(36).slice(-3)}.0`;
    const now = new Date().toISOString();
    const releaseContract: BootstrappedCapability = {
      ...existing,
      version,
      tier: 'L3_RELEASE',
      effectClass: input.effectClass ?? existing.effectClass,
      runtimeScope: input.runtimeScope ?? existing.runtimeScope,
      inputSchema: input.inputSchema ?? existing.inputSchema,
      outputSchema: input.outputSchema ?? existing.outputSchema,
      permissions: input.permissions,
      sourceCode,
      digest: computeDigest({
        tier: 'L3_RELEASE',
        name: existing.name,
        version,
        sourceCode,
        permissions: input.permissions,
      }),
      status: input.approved ? 'active' : 'pending_approval',
      updatedAt: now,
    };

    if (!input.approved) {
      this.contracts.set(releaseContract.id, releaseContract);
      throw new Error(`L3 Release "${releaseContract.name}" requires explicit user permission approval`);
    }

    if (releaseContract.verifyContract) {
      const report = await verifyCapabilityContract({ ...releaseContract, sourceCode }, releaseContract.verifyContract);
      if (!report.ok) throw Error(report.status);
    }

    const hotSwap = await this.kernel.hotSwapCapability({
      taskId: input.taskId,
      contract: releaseContract,
      prepare: async () => ({
        handler: async (args, ctx) => {
          const broker = new HostResourceBroker(
            releaseContract.id,
            ctx.workspaceDir,
            releaseContract.permissions,
            this.secretStore,
            (violation) => {
              this.violations.push(violation);
            },
          );
          const { output, durationMs } = await runBrokeredCapability({
            sourceCode,
            input: args,
            broker,
            inputSchema: releaseContract.inputSchema,
            outputSchema: releaseContract.outputSchema,
            timeoutMs: releaseContract.permissions.timeoutMs,
          });
          return {
            output,
            summary: `Executed L3 release ${releaseContract.name}@${releaseContract.version} (${durationMs}ms)`,
          };
        },
        healthCheck: async () => true,
      }),
    });

    this.contracts.set(releaseContract.id, releaseContract);
    this.kernel.events.append({
      taskId: input.taskId ?? 'system',
      kind: 'capability.promoted',
      payload: {
        capabilityId: releaseContract.id,
        fromTier: existing.tier,
        toTier: 'L3_RELEASE',
        digest: releaseContract.digest,
        epoch: hotSwap.toEpoch,
      },
    });

    return { contract: releaseContract, hotSwap };
  }

  /**
   * Kernel Plugin exposing lean meta-programming tools:
   * `cap_search` (compact cards without bloating prompt) and `cap_forge_l1`.
   */
  createMetaToolsPlugin(): KernelPlugin {
    const engine = this;
    const now = new Date().toISOString();
    return {
      id: 'builtin.bootstrap-meta',
      name: 'Self-Bootstrapping Meta-Tools',
      setup(kernel, scope) {
        kernel.registerScopedCapability(
          scope,
          {
            id: 'meta.cap_search',
            name: 'cap_search',
            version: '2.0.0',
            tier: 'BUILTIN',
            digest: computeDigest({ id: 'meta.cap_search', v: '2.0.0' }),
            runtimeScope: 'portable',
            effectClass: 'read_only',
            description: 'Search active capabilities by keyword (lazy discovery without prompt bloat).',
            tags: ['meta', 'discovery'],
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
            outputSchema: { type: 'object' },
            permissions: DEFAULT_L1_PERMISSIONS,
            status: 'active',
            evidenceCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          async (args) => {
            const q = String(args.query ?? '').toLowerCase();
            const matches = kernel
              .listActiveCapabilities()
              .filter(
                (c) =>
                  c.name.toLowerCase().includes(q) ||
                  c.description.toLowerCase().includes(q) ||
                  c.tags.some((t) => t.toLowerCase().includes(q)),
              )
              .map((c) => ({
                id: c.id,
                name: c.name,
                tier: c.tier,
                version: c.version,
                effectClass: c.effectClass,
                description: c.description,
              }));
            return { output: { matches, count: matches.length } };
          },
        );

        kernel.registerScopedCapability(
          scope,
          {
            id: 'meta.cap_forge_l1',
            name: 'cap_forge_l1',
            version: '2.0.0',
            tier: 'BUILTIN',
            digest: computeDigest({ id: 'meta.cap_forge_l1', v: '2.0.0' }),
            runtimeScope: 'portable',
            effectClass: 'idempotent',
            description: 'Author, statically audit, test, and mount an L1 pure-function capability. Returns similarCapabilities and an advisory upgrade-first recommendation. Supply verifyContract with smoke and rejection cases and a permission ceiling.',
            tags: ['meta', 'bootstrap'],
            inputSchema: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                allowedHosts: { type: 'array', items: { type: 'string' }, description: 'Comparison only, grants no access.' },
                sourceCode: { type: 'string' },
                sampleInput: { type: 'object' },
                verifyContract: verifyContractSchema,
              },
              required: ['name', 'description', 'sourceCode', 'sampleInput'],
            },
            outputSchema: { type: 'object' },
            permissions: DEFAULT_L1_PERMISSIONS,
            status: 'active',
            evidenceCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          async (args, ctx) => {
            const { contract, metadata } = await engine.forgeL1Fragment({
              tags: args.tags as string[] | undefined,
              allowedHosts: args.allowedHosts as string[] | undefined,
              name: String(args.name),
              description: String(args.description),
              sourceCode: String(args.sourceCode),
              inputSchema: { type: 'object' },
              outputSchema: { type: 'object' },
              verifyContract: args.verifyContract as CapabilityVerifyContract | undefined,
              sampleInputs: [{ input: (args.sampleInput as Record<string, unknown>) ?? {} }],
              taskId: ctx.taskId,
            });
            return {
              output: {
                ...metadata,
                capabilityId: contract.id,
                name: contract.name,
                digest: contract.digest,
                tier: contract.tier,
              },
              summary: `Forged and mounted L1 capability "${contract.name}"`,
            };
          },
        );
      },
    };
  }
}
