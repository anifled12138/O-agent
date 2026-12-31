import { Microkernel } from '@harness/kernel';
import { describe, expect, it, vi } from 'vitest';
import { BootstrapEngine, type ForgeFragmentInput } from '../src/engine.js';

function setup() {
  const kernel = new Microkernel('rt_boot_hardening');
  const engine = new BootstrapEngine(kernel);
  const fragment: ForgeFragmentInput = {
    name: 'echo_value',
    description: 'Return the supplied value',
    sourceCode: '(input) => ({ value: input.value })',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
    sampleInputs: [{ input: { value: 'sample' } }],
  };
  return { kernel, engine, fragment };
}

describe('bootstrap promotion safeguards', () => {
  it.each([
    "eval('1')",
    "require('fs')",
    'process.env',
    'Math.random()',
    'fetch(input.url)',
    'Object.setPrototypeOf(input, null)',
  ])('rejects %s before replay or hot-swap and keeps L1 callable', async expression => {
    const { kernel, engine, fragment } = setup();
    const { contract } = await engine.forgeL1Fragment(fragment);
    const original = { ...contract };
    const replay = vi.spyOn(engine, 'verifyReplayEquivalence');
    const swap = vi.spyOn(kernel, 'hotSwapCapability');

    await expect(engine.promoteToCapsule({
      capabilityId: contract.id,
      candidateSourceCode: `(input) => ({ value: input.value, extra: ${expression} })`,
      enableReplayGate: false,
    })).rejects.toThrow(/^L2 security audit failed: /);

    expect(replay).not.toHaveBeenCalled();
    expect(swap).not.toHaveBeenCalled();
    expect(engine.getContract(contract.id)).toEqual(original);
    expect(kernel.listActiveCapabilities()).toContainEqual(original);
    const lease = kernel.acquireLease();
    try {
      const result = await lease.invoke(fragment.name, { value: 'live' }, {
        runtimeId: kernel.runtimeId, taskId: 'task', nodeId: 'node', toolCallId: 'call', workspaceDir: process.cwd(),
      });
      expect(result.output).toEqual({ value: 'live' });
    } finally {
      await lease.release();
    }
  });

  it('starts at minor 1 after a base-36 release minor and increments numeric minors', async () => {
    const { kernel, engine, fragment } = setup();
    const { contract } = await engine.forgeL1Fragment(fragment);
    const capabilityId = contract.id;
    await engine.promoteToRelease({
      capabilityId, version: '2.a1b.0', approved: true, permissions: contract.permissions,
    });
    for (const version of ['1.1.0-l2', '1.2.0-l2']) {
      const capsule = await engine.promoteToCapsule({ capabilityId });
      expect(capsule.replayReport.passed).toBe(true);
      expect(capsule.contract.version).toBe(version);
      expect(kernel.listActiveCapabilities()).toContainEqual(expect.objectContaining({
        id: capabilityId, tier: 'L2_CAPSULE', version,
      }));
    }
  });

  it.each(['name', 'sourceCode'])('rejects blank %s before mounting an L1 fragment', async field => {
    const { kernel, engine, fragment } = setup();
    await expect(engine.forgeL1Fragment({ ...fragment, [field]: ' \t\n' }))
      .rejects.toThrow(`${field} must not be blank`);
    expect(engine.listContracts()).toEqual([]);
    expect(kernel.listActiveCapabilities()).toEqual([]);
  });
});
