import { describe, expect, it } from 'vitest';
import { computeDigest, type CapabilityContract } from '@harness/protocol';
import { Microkernel } from '../src/microkernel.js';

function makeCap(id: string, name: string, version: string): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id,
    name,
    version,
    tier: 'L3_RELEASE',
    digest: computeDigest({ id, name, version }),
    runtimeScope: 'portable',
    effectClass: 'read_only',
    description: `Version ${version}`,
    tags: ['test'],
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: [],
      fsWritePaths: [],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 64,
      timeoutMs: 3000,
    },
    status: 'active',
    evidenceCount: 1,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Microkernel Spatio-Temporal Scope & 2PC Atomic Hot-Swap', () => {
  it('reverses all plugin side effects in LIFO order on unmount', async () => {
    const kernel = new Microkernel('rt_test');
    const order: string[] = [];

    await kernel.mountPlugin({
      id: 'plug.alpha',
      name: 'Alpha',
      setup(k, scope) {
        scope.effect('first', () => { order.push('dispose:first'); });
        scope.effect('second', () => { order.push('dispose:second'); });
        k.registerScopedCapability(scope, makeCap('cap.alpha', 'alpha_tool', '1.0.0'), async () => ({
          output: { ok: true },
        }));
      },
    });

    expect(kernel.listActiveCapabilities().some((c) => c.name === 'alpha_tool')).toBe(true);
    const res = await kernel.unmountPlugin('plug.alpha');
    expect(res.errors).toHaveLength(0);
    expect(kernel.listActiveCapabilities().some((c) => c.name === 'alpha_tool')).toBe(false);
    // LIFO order: capability unregister -> second -> first
    expect(order).toEqual(['dispose:second', 'dispose:first']);
  });

  it('guarantees zero version tearing during concurrent 2PC hot-swap and drains old scope after lease release', async () => {
    const kernel = new Microkernel('rt_hotswap');
    let v1Disposed = false;
    const v1Contract = makeCap('cap.calc', 'calc', '1.0.0');
    const v2Contract = makeCap('cap.calc', 'calc', '2.0.0');

    await kernel.hotSwapCapability({
      contract: v1Contract,
      prepare: async (scope) => {
        scope.effect('v1-cleanup', () => { v1Disposed = true; });
        return { handler: async () => ({ output: { version: 'v1' } }) };
      },
    });

    // Turn A acquires lease at Epoch 1
    const leaseA = kernel.acquireLease();
    expect(leaseA.epoch).toBe(1);

    // Concurrent hot-swap commits v2 at Epoch 2 while Turn A is still active
    const swapRec = await kernel.hotSwapCapability({
      contract: v2Contract,
      prepare: async () => ({
        handler: async () => ({ output: { version: 'v2' } }),
      }),
    });

    expect(swapRec.fromEpoch).toBe(1);
    expect(swapRec.toEpoch).toBe(2);
    expect(swapRec.activeLeasesDrained).toBe(1);
    expect(v1Disposed).toBe(false);
    expect(kernel.getDrainingCount()).toBe(1);

    // Turn B acquires lease at Epoch 2 -> immediately sees v2
    const leaseB = kernel.acquireLease();
    const resB = await leaseB.invoke('calc', {}, { taskId: 't', nodeId: 'n', toolCallId: 'c1', workspaceDir: '.', runtimeId: 'rt' });
    expect(resB.output.version).toBe('v2');

    // Turn A still pinned to Epoch 1 -> still sees v1 (ZERO version tearing!)
    const resA = await leaseA.invoke('calc', {}, { taskId: 't', nodeId: 'n', toolCallId: 'c2', workspaceDir: '.', runtimeId: 'rt' });
    expect(resA.output.version).toBe('v1');

    // Release Turn A -> old v1 scope drains automatically
    await leaseA.release();
    expect(v1Disposed).toBe(true);
    expect(kernel.getDrainingCount()).toBe(0);
    await leaseB.release();

    // O(1) Rollback back to immutable v1 bundle
    const rb = await kernel.rollbackCapability({ capabilityId: 'cap.calc', targetDigest: v1Contract.digest });
    expect(rb.toEpoch).toBe(3);
    const leaseC = kernel.acquireLease();
    const resC = await leaseC.invoke('calc', {}, { taskId: 't', nodeId: 'n', toolCallId: 'c3', workspaceDir: '.', runtimeId: 'rt' });
    expect(resC.output.version).toBe('v1');
    await leaseC.release();
  });

  it('isolates branch-scoped overlay capabilities from global/other branches and disposes cleanly on abort', async () => {
    const kernel = new Microkernel('rt_branch');
    const branchScope = kernel.rootScope.fork('branch:exp_1');
    kernel.registerBranchCapability(
      'exp_1',
      branchScope,
      makeCap('cap.staged', 'staged_calc', '0.1.0-branch'),
      async () => ({ output: { from: 'exp_1' } }),
    );

    // Invisible to global lease and other branches
    expect(kernel.listActiveCapabilities().some((c) => c.name === 'staged_calc')).toBe(false);
    expect(kernel.listActiveCapabilities('exp_2').some((c) => c.name === 'staged_calc')).toBe(false);
    // Visible to branch exp_1
    expect(kernel.listActiveCapabilities('exp_1').some((c) => c.name === 'staged_calc')).toBe(true);

    const leaseExp1 = kernel.acquireLease({ branchId: 'exp_1' });
    const leaseGlobal = kernel.acquireLease();
    try {
      const r = await leaseExp1.invoke(
        'staged_calc',
        {},
        { taskId: 't', nodeId: 'n', toolCallId: 'c1', workspaceDir: '.', runtimeId: 'rt' },
      );
      expect(r.output.from).toBe('exp_1');
      await expect(
        leaseGlobal.invoke(
          'staged_calc',
          {},
          { taskId: 't', nodeId: 'n', toolCallId: 'c2', workspaceDir: '.', runtimeId: 'rt' },
        ),
      ).rejects.toThrow(/not found/);
    } finally {
      await leaseExp1.release();
      await leaseGlobal.release();
    }

    // Disposing branch scope atomically removes staged capability
    await branchScope.dispose();
    expect(kernel.listActiveCapabilities('exp_1').some((c) => c.name === 'staged_calc')).toBe(false);
  });

  it('supports ServiceRegistry and declarative requires cascade-suspend and auto-resume', async () => {
    const kernel = new Microkernel('rt_services');
    let consumerMounted = 0;
    let consumerDisposed = 0;

    // Mount downstream consumer BEFORE upstream provider -> enters suspended state cleanly
    await kernel.mountPlugin({
      id: 'plugin:consumer',
      name: 'Consumer',
      requires: ['plugin:provider', 'service:math.adder'],
      setup(k, scope) {
        consumerMounted++;
        const adder = k.getService<(a: number, b: number) => number>('math.adder')!;
        k.registerScopedCapability(
          scope,
          makeCap('cap.double_add', 'double_add', '1.0.0'),
          async (args) => ({ output: { val: adder(Number(args.a), Number(args.b)) * 2 } }),
        );
        scope.effect('consumer-cleanup', () => {
          consumerDisposed++;
        });
      },
    });
    expect(kernel.getPluginState('plugin:consumer')).toBe('suspended');
    expect(consumerMounted).toBe(0);

    // Mount upstream provider -> consumer automatically resumes!
    const providerPlugin = {
      id: 'plugin:provider',
      name: 'Provider',
      provides: ['math.adder'],
      setup(k: Microkernel, scope: import('../src/scope.js').Scope) {
        k.provideService(scope, 'math.adder', (a: number, b: number) => a + b);
      },
    };
    await kernel.mountPlugin(providerPlugin);
    expect(kernel.getPluginState('plugin:provider')).toBe('mounted');
    expect(kernel.getPluginState('plugin:consumer')).toBe('mounted');
    expect(consumerMounted).toBe(1);

    const lease = kernel.acquireLease();
    const out = await lease.invoke(
      'double_add',
      { a: 3, b: 4 },
      { taskId: 't', nodeId: 'n', toolCallId: 'c1', workspaceDir: '.', runtimeId: 'rt' },
    );
    expect(out.output.val).toBe(14);
    await lease.release();

    // Unmount upstream provider -> consumer is cascade-suspended & disposed (zero dangling refs!)
    const un = await kernel.unmountPlugin('plugin:provider');
    expect(un.suspendedDependents).toContain('plugin:consumer');
    expect(kernel.getPluginState('plugin:consumer')).toBe('suspended');
    expect(consumerDisposed).toBe(1);
    expect(kernel.services.has('math.adder')).toBe(false);
    expect(kernel.listActiveCapabilities().some((c) => c.name === 'double_add')).toBe(false);

    // Re-mount upstream provider -> consumer automatically comes back online!
    await kernel.mountPlugin(providerPlugin);
    expect(kernel.getPluginState('plugin:consumer')).toBe('mounted');
    expect(consumerMounted).toBe(2);
    expect(kernel.listActiveCapabilities().some((c) => c.name === 'double_add')).toBe(true);
  });
});
