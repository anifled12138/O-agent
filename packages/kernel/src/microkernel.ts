import { AsyncLocalStorage } from 'node:async_hooks';
import { Ajv } from 'ajv';
const compiled = new WeakMap<object, ReturnType<Ajv['compile']>>();
export function schemaFor(schema: object): ReturnType<Ajv['compile']> {
  const cached = compiled.get(schema);
  if (cached) return cached;
  const validate = new Ajv({
    strictSchema: true,
    strictTypes: false,
    ownProperties: true,
    addUsedSchema: false,
    validateFormats: false,
  }).compile(schema);
  compiled.set(schema, validate);
  return validate;
}
import {
  newId,
  type CapabilityContract,
  type CompensationSpec,
  type HotSwapRecord,
  type RegistryEpochSnapshot,
} from '@harness/protocol';
import { EventStore, type EventJournal } from './event-store.js';
import { Scope } from './scope.js';
import { ServiceRegistry } from './service-registry.js';

export interface CapabilityExecutionContext {
  taskId: string;
  nodeId: string;
  toolCallId: string;
  workspaceDir: string;
  epoch: number;
  runtimeId: string;
  signal?: AbortSignal;
  sessionId?: string;
  runId?: string;
  source?: 'agent' | 'cron' | 'subagent';
  maxInlineChars?: number;
  allowOutsideWorkspace?: boolean;
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
  onAccess?: (kind: 'read' | 'write', path: string) => void;
  authorize?: (contract: CapabilityContract, args: Record<string, unknown>) => Promise<boolean>;
}

export interface CapabilityExecutionResult {
  output: Record<string, unknown>;
  /** Optional smaller projection for the model, leaving the full result for the host. */
  llmOverrideOutput?: unknown;
  /** Full captured text for durable storage when output is only a preview. */
  artifactOutput?: string;
  compensation?: CompensationSpec;
  summary?: string;
}

export type CapabilityHandler = (
  args: Record<string, unknown>,
  ctx: CapabilityExecutionContext,
) => Promise<CapabilityExecutionResult>;

export interface MountedCapability {
  contract: CapabilityContract;
  handler: CapabilityHandler;
  scope: Scope;
  healthCheck?: () => Promise<boolean>;
}

export interface KernelPlugin {
  id: string;
  name: string;
  /** Optional plugin IDs or service names (`service:<name>`) that must be active before mounting. */
  requires?: string[];
  /** Optional service names published by this plugin (informational + cascade tracking). */
  provides?: string[];
  setup: (kernel: Microkernel, scope: Scope) => void | Promise<void>;
}

export type PluginLifecycleState = 'mounted' | 'suspended' | 'failed' | 'unmounted';

/**
 * Per-Turn Release Lease pinning a fixed registry epoch.
 * Guarantees 0 concurrent version-mixing during atomic hot-swaps.
 */
export class TurnLease {
  private released = false;

  constructor(
    public readonly id: string,
    public readonly epoch: number,
    private readonly snapshot: ReadonlyMap<string, MountedCapability>,
    private readonly onRelease: (lease: TurnLease) => Promise<void>,
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  listContracts(): CapabilityContract[] {
    return Array.from(this.snapshot.values()).map((entry) => entry.contract);
  }

  getCapability(nameOrId: string): MountedCapability | undefined {
    const direct = this.snapshot.get(nameOrId);
    if (direct) return direct;
    for (const entry of this.snapshot.values()) {
      if (entry.contract.name === nameOrId) return entry;
    }
    return undefined;
  }

  async invoke(
    nameOrId: string,
    args: Record<string, unknown>,
    ctx: Omit<CapabilityExecutionContext, 'epoch'>,
  ): Promise<CapabilityExecutionResult> {
    if (this.released) {
      throw new Error(`TurnLease ${this.id} already released`);
    }
    const mounted = this.getCapability(nameOrId);
    if (!mounted) {
      throw new Error(`Capability "${nameOrId}" not found in pinned epoch ${this.epoch}`);
    }
    if (
      ctx.source === 'cron' &&
      !ctx.authorize &&
      (mounted.contract.effectClass !== 'read_only' || mounted.contract.tier !== 'BUILTIN')
    )
      throw new Error('Scheduled calls require explicit authorization');
    if (
      (ctx.source === 'subagent' || ctx.taskId.endsWith(':sub')) &&
      (mounted.contract.effectClass !== 'read_only' || mounted.contract.tier !== 'BUILTIN')
    )
      throw new Error('Subagent requires a read-only builtin');
    const validate = schemaFor(mounted.contract.inputSchema);
    const input = structuredClone(args);
    if (!validate(input))
      throw new Error(
        'Invalid inputSchema: ' + validate.errors?.map((e) => e.instancePath + ' ' + e.message).join(', '),
      );
    if (ctx.authorize && !(await ctx.authorize(mounted.contract, input)))
      throw new Error('Permission denied');
    ctx.signal?.throwIfAborted();
    return mounted.handler(input, { ...ctx, epoch: this.epoch });
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.onRelease(this);
  }
}

interface DrainingEntry {
  mounted: MountedCapability;
  pinnedUntilEpoch: number;
}

/**
 * Spatio-Temporal Composable Microkernel.
 * - Everything-as-a-plugin with Scope/Disposer automatic side-effect reversal
 * - Epoch-versioned immutable capability registry
 * - 4-phase atomic hot-swap (prepare -> validate -> commit -> drain)
 * - Per-Turn Release Lease with zero version tearing and O(1) rollback
 */
export class Microkernel {
  public readonly rootScope: Scope;
  public readonly events: EventStore;
  public readonly services: ServiceRegistry;

  private epoch = 0;
  private activeMap = new Map<string, MountedCapability>();
  private readonly branchOverlays = new Map<string, Map<string, MountedCapability>>();
  private readonly historyBundles = new Map<string, Map<string, MountedCapability>>();
  private readonly activeLeases = new Map<string, TurnLease>();
  private readonly drainingQueue: DrainingEntry[] = [];
  private readonly plugins = new Map<string, Scope>();
  private readonly setupScope = new AsyncLocalStorage<Scope>();
  private readonly pluginDefs = new Map<string, KernelPlugin>();
  private readonly pluginFailures = new Map<string, string>();
  private readonly suspendedPlugins = new Map<string, KernelPlugin>();
  private readonly hotSwapHistory: HotSwapRecord[] = [];
  private serviceRefresh: Promise<void> = Promise.resolve();
  private closing = false;
  private swapLock: Promise<void> = Promise.resolve();

  constructor(public readonly runtimeId: string, journal?: EventJournal) {
    this.rootScope = new Scope(`kernel:${runtimeId}`);
    this.events = new EventStore(runtimeId, journal);
    this.services = new ServiceRegistry();
    this.services.subscribe(this.rootScope, () => {
      this.serviceRefresh = this.serviceRefresh.then(async () => {
        if (this.closing) return;
        for (const id of [...this.plugins.keys()]) {
          const plugin = this.pluginDefs.get(id);
          if (!plugin || this.areDependenciesSatisfied(plugin.requires)) continue;
          await this.unmountPlugin(id, { keepSuspended: true });
          this.suspendedPlugins.set(id, plugin);
        }
        await this.resumeReadyDependents();
      }).catch(error => { console.error('Plugin dependency refresh failed', error); });
    });
  }

  /** Publish a scope-bound named service for decoupled cross-plugin collaboration. */
  provideService<T>(scope: Scope, name: string, instance: T): void {
    this.services.provide(scope, name, instance);
  }

  /** Resolve a named service published by another plugin or host. */
  getService<T>(name: string): T | undefined {
    return this.services.get<T>(name);
  }

  /** Services can bind registrations to the caller even across concurrent async plugin setups. */
  get currentPluginScope(): Scope | undefined {
    return this.setupScope.getStore();
  }

  // Legacy server DTO exposes only mount state. listPluginStates includes
  // setup failures and their causes even when there is no mounted scope.
  getPluginState(pluginId: string): Exclude<PluginLifecycleState, 'failed'> {
    if (this.plugins.has(pluginId)) return 'mounted';
    if (this.suspendedPlugins.has(pluginId)) return 'suspended';
    return 'unmounted';
  }

  listPluginStates(): Array<{ id: string; state: PluginLifecycleState; lastError?: string; requires: string[] }> {
    const ids = new Set([...this.plugins.keys(), ...this.suspendedPlugins.keys(), ...this.pluginFailures.keys()]);
    return Array.from(ids).map((id) => ({
      id,
      state: this.pluginFailures.has(id) ? 'failed' : this.getPluginState(id),
      lastError: this.pluginFailures.get(id),
      requires: [...(this.pluginDefs.get(id)?.requires ?? [])],
    }));
  }

  private areDependenciesSatisfied(requires?: string[]): boolean {
    if (!requires || requires.length === 0) return true;
    for (const dep of requires) {
      if (dep.startsWith('service:')) {
        if (!this.services.has(dep.slice(8))) return false;
      } else if (!this.plugins.has(dep) && !this.services.has(dep)) {
        return false;
      }
    }
    return true;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  get activeLeaseCount(): number {
    return this.activeLeases.size;
  }

  getEpochSnapshot(): RegistryEpochSnapshot {
    const digests: Record<string, string> = {};
    for (const [id, entry] of this.activeMap.entries()) {
      digests[id] = entry.contract.digest;
    }
    return {
      epoch: this.epoch,
      activeLeaseCount: this.activeLeases.size,
      capabilityDigests: digests,
      updatedAt: new Date().toISOString(),
    };
  }

  getHotSwapHistory(): HotSwapRecord[] {
    return [...this.hotSwapHistory];
  }

  listActiveCapabilities(branchId?: string): CapabilityContract[] {
    const merged = new Map(this.activeMap);
    if (branchId) {
      const overlay = this.branchOverlays.get(branchId);
      if (overlay) {
        for (const [id, entry] of overlay.entries()) {
          merged.set(id, entry);
        }
      }
    }
    return Array.from(merged.values()).map((m) => m.contract);
  }

  /** Acquire an immutable TurnLease pinned to the current registry epoch (and optional branch overlay). */
  acquireLease(options?: { branchId?: string }): TurnLease {
    const pinnedSnapshot = new Map(this.activeMap);
    if (options?.branchId) {
      const overlay = this.branchOverlays.get(options.branchId);
      if (overlay) {
        for (const [id, entry] of overlay.entries()) {
          pinnedSnapshot.set(id, entry);
        }
      }
    }
    const lease = new TurnLease(newId('lease'), this.epoch, pinnedSnapshot, async (released) => {
      this.activeLeases.delete(released.id);
      await this.drainEligible();
    });
    this.activeLeases.set(lease.id, lease);
    return lease;
  }

  /**
   * Registers an ephemeral branch-scoped capability inside a branch overlay.
   * Invisible to global leases and other branches; atomically removed when `scope` disposes.
   */
  registerBranchCapability(
    branchId: string,
    scope: Scope,
    contract: CapabilityContract,
    handler: CapabilityHandler,
  ): void {
    const cleanBranch = branchId.trim();
    if (!cleanBranch) throw new Error('branchId 不能为空');
    const existingOverlay = this.branchOverlays.get(cleanBranch) ?? new Map<string, MountedCapability>();
    const nextOverlay = new Map(existingOverlay);
    const mounted: MountedCapability = { contract, handler, scope };
    nextOverlay.set(contract.id, mounted);
    this.branchOverlays.set(cleanBranch, nextOverlay);

    scope.effect(`unregister-branch-capability:${cleanBranch}:${contract.id}`, () => {
      const curOverlay = this.branchOverlays.get(cleanBranch);
      if (!curOverlay) return;
      const cur = curOverlay.get(contract.id);
      if (cur && cur.contract.digest === contract.digest) {
        const updated = new Map(curOverlay);
        updated.delete(contract.id);
        if (updated.size === 0) this.branchOverlays.delete(cleanBranch);
        else this.branchOverlays.set(cleanBranch, updated);
      }
    });
  }

  /**
   * Mount a kernel plugin inside its own disposable Scope.
   * - If declared `requires` are not yet active, enters `suspended` state and auto-mounts
   *   as soon as all upstream dependencies become available.
   * - After mounting, automatically resumes any previously suspended downstream plugins.
   */
  async mountPlugin(plugin: KernelPlugin): Promise<Scope> {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Plugin "${plugin.id}" is already mounted`);
    }
    this.pluginDefs.set(plugin.id, plugin);
    this.pluginFailures.delete(plugin.id);

    if (!this.areDependenciesSatisfied(plugin.requires)) {
      this.suspendedPlugins.set(plugin.id, plugin);
      return this.rootScope.fork(`plugin-suspended:${plugin.id}`);
    }

    this.suspendedPlugins.delete(plugin.id);
    const pluginScope = this.rootScope.fork(`plugin:${plugin.id}`);
    try {
      await this.setupScope.run(pluginScope, () => plugin.setup(this, pluginScope));
      this.plugins.set(plugin.id, pluginScope);
    } catch (err) {
      this.pluginFailures.set(plugin.id, String(err));
      await pluginScope.dispose();
      throw err;
    }

    await this.resumeReadyDependents();
    return pluginScope;
  }

  private async resumeReadyDependents(): Promise<void> {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, waiting] of [...this.suspendedPlugins.entries()]) {
        if (!this.suspendedPlugins.has(id)) continue;
        if (this.plugins.has(id)) {
          this.suspendedPlugins.delete(id);
          continue;
        }
        if (this.areDependenciesSatisfied(waiting.requires)) {
          this.suspendedPlugins.delete(id);
          const depScope = this.rootScope.fork(`plugin:${id}`);
          try {
            await this.setupScope.run(depScope, () => waiting.setup(this, depScope));
            this.plugins.set(id, depScope);
            progressed = true;
          } catch (error) {
            const { errors } = await depScope.dispose();
            const lastError = [String(error), ...errors].join('\n');
            this.pluginFailures.set(id, lastError);
            this.events.append({ taskId: this.runtimeId, kind: 'run.hook_failed',
              payload: { hook: 'plugin.resume', pluginId: id, lastError } });
          }
        }
      }
    }
  }

  /**
   * Unmount a plugin and atomically dispose every side effect it registered.
   * Any downstream mounted plugins declaring `requires` on this plugin (or its services)
   * are automatically cascade-suspended to prevent dangling references, and will auto-resume
   * if this plugin is re-mounted later.
   */
  async unmountPlugin(
    pluginId: string,
    options?: { keepSuspended?: boolean },
  ): Promise<{ disposedCount: number; errors: string[]; suspendedDependents: string[] }> {
    if (!options?.keepSuspended) {
      this.suspendedPlugins.delete(pluginId);
      this.pluginFailures.delete(pluginId);
    }
    const scope = this.plugins.get(pluginId);
    if (!scope) {
      return { disposedCount: 0, errors: [], suspendedDependents: [] };
    }

    const providedServices = new Set([
      ...this.services.listByScope(scope),
      ...(this.pluginDefs.get(pluginId)?.provides ?? []),
    ]);

    const suspendedDependents: string[] = [];
    const errors: string[] = [];
    let disposedCount = 0;

    // Cascade-suspend mounted dependents first (reverse dependency order)
    for (const [otherId] of [...this.plugins.entries()]) {
      if (otherId === pluginId) continue;
      const otherDef = this.pluginDefs.get(otherId);
      const reqs = otherDef?.requires ?? [];
      const depends = reqs.some(
        (r) =>
          r === pluginId ||
          (r.startsWith('service:') && providedServices.has(r.slice(8))) ||
          providedServices.has(r),
      );
      if (depends && otherDef) {
        const sub = await this.unmountPlugin(otherId, { keepSuspended: true });
        this.suspendedPlugins.set(otherId, otherDef);
        disposedCount += sub.disposedCount;
        errors.push(...sub.errors);
        suspendedDependents.push(otherId, ...sub.suspendedDependents);
      }
    }

    this.plugins.delete(pluginId);
    const res = await scope.dispose();
    disposedCount += res.disposedCount;
    errors.push(...res.errors);
    return { disposedCount, errors, suspendedDependents };
  }

  /**
   * Direct capability registration bound to a caller's Scope (for built-ins & L1 ephemeral extensions).
   * Automatically removes capability and advances epoch when scope disposes!
   */
  listPluginTools(id: string): string[] {
    const scope = this.plugins.get(id);
    return [...this.activeMap.values()].filter(c => scope && c.scope === scope).map(c => c.contract.name);
  }

  registerScopedCapability(scope: Scope, contract: CapabilityContract, handler: CapabilityHandler): void {
    if (
      this.activeMap.has(contract.id) ||
      [...this.activeMap.values()].some((c) => c.contract.name === contract.name)
    )
      throw new Error('Duplicate capability: ' + contract.name);
    const mounted: MountedCapability = { contract, handler, scope };
    const nextMap = new Map(this.activeMap);
    nextMap.set(contract.id, mounted);
    this.activeMap = nextMap;
    this.epoch++;
    this.recordHistoricalBundle(mounted);

    scope.effect(`unregister-capability:${contract.id}`, () => {
      const current = this.activeMap.get(contract.id);
      if (current && current.contract.digest === contract.digest) {
        const updated = new Map(this.activeMap);
        updated.delete(contract.id);
        this.activeMap = updated;
        this.epoch++;
      }
    });
  }

  /**
   * 4-Phase Atomic Hot-Swap (Prepare -> Validate -> Commit -> Drain).
   * Serialized under swapLock to guarantee strict linearizability of epochs.
   */
  async hotSwapCapability(params: {
    taskId?: string;
    contract: CapabilityContract;
    prepare: (candidateScope: Scope) => Promise<{
      handler: CapabilityHandler;
      healthCheck?: () => Promise<boolean>;
    }>;
  }): Promise<HotSwapRecord> {
    let releaseLock!: () => void;
    const prev = this.swapLock;
    this.swapLock = new Promise<void>((res) => {
      releaseLock = res;
    });
    await prev;

    const fromEntry = this.activeMap.get(params.contract.id);
    const fromEpoch = this.epoch;
    const candidateScope = this.rootScope.fork(`cap:${params.contract.id}@${params.contract.version}`);

    try {
      // Phase 1: PREPARE
      const prepared = await params.prepare(candidateScope);

      // Phase 2: VALIDATE
      if (!params.contract.id || !params.contract.name || !params.contract.digest) {
        throw new Error('Invalid capability contract: missing id, name, or digest');
      }
      if (prepared.healthCheck) {
        const healthy = await prepared.healthCheck();
        if (!healthy) {
          throw new Error(`Candidate capability "${params.contract.name}" failed health probe`);
        }
      }
      // Check name collision with a different capability ID
      for (const [existingId, existing] of this.activeMap.entries()) {
        if (existingId !== params.contract.id && existing.contract.name === params.contract.name) {
          throw new Error(
            `Capability name collision: "${params.contract.name}" already owned by ${existingId}`,
          );
        }
      }

      // Phase 3: COMMIT (atomic pointer swap + epoch advance)
      const commitStart = performance.now();
      const activeContract: CapabilityContract = {
        ...params.contract,
        status: 'active',
        updatedAt: new Date().toISOString(),
      };
      const mounted: MountedCapability = {
        contract: activeContract,
        handler: prepared.handler,
        scope: candidateScope,
        healthCheck: prepared.healthCheck,
      };
      const nextMap = new Map(this.activeMap);
      nextMap.set(activeContract.id, mounted);
      this.activeMap = nextMap;
      this.epoch++;
      this.recordHistoricalBundle(mounted);
      const commitLatencyMs = Number((performance.now() - commitStart).toFixed(3));

      // Phase 4: DRAIN old version once pinned leases finish
      let activeLeasesDrained = 0;
      if (fromEntry && fromEntry.scope !== candidateScope) {
        const leasesPinningOld = Array.from(this.activeLeases.values()).filter(
          (l) => l.epoch <= fromEpoch,
        ).length;
        activeLeasesDrained = leasesPinningOld;
        if (leasesPinningOld === 0) {
          await fromEntry.scope.dispose();
        } else {
          this.drainingQueue.push({
            mounted: fromEntry,
            pinnedUntilEpoch: fromEpoch,
          });
        }
      }

      const record: HotSwapRecord = {
        id: newId('swap'),
        capabilityId: activeContract.id,
        fromDigest: fromEntry?.contract.digest ?? null,
        toDigest: activeContract.digest,
        fromEpoch,
        toEpoch: this.epoch,
        phase: 'completed',
        commitLatencyMs,
        activeLeasesDrained,
        timestamp: new Date().toISOString(),
      };
      this.hotSwapHistory.push(record);

      this.events.append({
        taskId: params.taskId ?? 'system',
        kind: 'capability.hotswapped',
        payload: { ...record },
      });

      return record;
    } catch (err) {
      // Atomic failure recovery: dispose candidate scope, active registry untouched
      await candidateScope.dispose();
      const record: HotSwapRecord = {
        id: newId('swap'),
        capabilityId: params.contract.id,
        fromDigest: fromEntry?.contract.digest ?? null,
        toDigest: params.contract.digest,
        fromEpoch,
        toEpoch: fromEpoch,
        phase: 'rolled_back',
        commitLatencyMs: 0,
        activeLeasesDrained: 0,
        timestamp: new Date().toISOString(),
        error: err instanceof Error ? err.message : String(err),
      };
      this.hotSwapHistory.push(record);
      throw err;
    } finally {
      releaseLock();
    }
  }

  /**
   * O(1) Rollback by re-activating a previously verified immutable release bundle.
   */
  async rollbackCapability(params: {
    taskId?: string;
    capabilityId: string;
    targetDigest: string;
  }): Promise<HotSwapRecord> {
    const versions = this.historyBundles.get(params.capabilityId);
    const historical = versions?.get(params.targetDigest);
    if (!historical) {
      throw new Error(
        `Historical bundle ${params.targetDigest} not found for capability ${params.capabilityId}`,
      );
    }
    const record = await this.hotSwapCapability({
      taskId: params.taskId,
      contract: { ...historical.contract, status: 'active' },
      prepare: async () => ({
        handler: historical.handler,
        healthCheck: historical.healthCheck,
      }),
    });
    this.events.append({
      taskId: params.taskId ?? 'system',
      kind: 'capability.rolled_back',
      payload: {
        capabilityId: params.capabilityId,
        targetDigest: params.targetDigest,
        newEpoch: record.toEpoch,
      },
    });
    return record;
  }

  /**
   * Unregister a mounted capability cleanly, advancing epoch and draining old leases.
   */
  async unregisterCapability(capabilityId: string): Promise<boolean> {
    const existing = this.activeMap.get(capabilityId);
    if (!existing) return false;
    const fromEpoch = this.epoch;
    const nextMap = new Map(this.activeMap);
    nextMap.delete(capabilityId);
    this.activeMap = nextMap;
    this.epoch++;

    const leasesPinningOld = Array.from(this.activeLeases.values()).filter(
      (l) => l.epoch <= fromEpoch,
    ).length;
    if (leasesPinningOld === 0) {
      await existing.scope.dispose();
    } else {
      this.drainingQueue.push({
        mounted: existing,
        pinnedUntilEpoch: fromEpoch,
      });
    }
    return true;
  }

  /** Wait until all currently draining older capability versions are fully disposed. */
  async drainEligible(): Promise<number> {
    let drained = 0;
    const minActiveEpoch =
      this.activeLeases.size === 0
        ? Infinity
        : Math.min(...Array.from(this.activeLeases.values()).map((l) => l.epoch));

    for (let i = this.drainingQueue.length - 1; i >= 0; i--) {
      const entry = this.drainingQueue[i];
      if (entry.pinnedUntilEpoch < minActiveEpoch) {
        this.drainingQueue.splice(i, 1);
        await entry.mounted.scope.dispose();
        drained++;
      }
    }
    return drained;
  }

  getDrainingCount(): number {
    return this.drainingQueue.length;
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    await this.serviceRefresh;
    for (const lease of Array.from(this.activeLeases.values())) {
      await lease.release();
    }
    await this.drainEligible();
    await this.rootScope.dispose();
    this.setupScope.disable();
  }

  private recordHistoricalBundle(mounted: MountedCapability): void {
    let versions = this.historyBundles.get(mounted.contract.id);
    if (!versions) {
      versions = new Map();
      this.historyBundles.set(mounted.contract.id, versions);
    }
    versions.set(mounted.contract.digest, mounted);
  }
}
