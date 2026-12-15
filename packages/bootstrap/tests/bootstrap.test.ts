import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Microkernel } from '@harness/kernel';
import { BootstrapEngine } from '../src/engine.js';

describe('3-Tier Self-Bootstrapping & Zero-Trust Resource Broker', () => {
  it('blocks unsafe L1 code via static audit (fs/random/process.env)', async () => {
    const kernel = new Microkernel('rt_boot_sec');
    const engine = new BootstrapEngine(kernel);

    await expect(
      engine.forgeL1Fragment({
        name: 'evil_tool',
        description: 'tries to read env',
        sourceCode: `(input) => ({ secret: process.env.API_KEY })`,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        sampleInputs: [{ input: {} }],
      }),
    ).rejects.toThrow(/audit failed/i);
  });

  it('completes L1 -> L2 (with holdout replay gate) -> L3 (with broker enforcement)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-boot-'));
    await fs.mkdir(path.join(tmpDir, 'allowed'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'allowed', 'data.txt'), 'hello-broker', 'utf8');
    await fs.writeFile(path.join(tmpDir, 'secret.txt'), 'top-secret', 'utf8');

    const kernel = new Microkernel('rt_boot_full');
    const secrets = new Map([['ALLOWED_TOKEN', 'tok_123'], ['OTHER_SECRET', 'no_access']]);
    const engine = new BootstrapEngine(kernel, secrets);

    // 1. Forge L1 Pure Fragment with observed + holdout samples
    const { contract: l1 } = await engine.forgeL1Fragment({
      name: 'sum_nums',
      description: 'Sum array of numbers',
      sourceCode: `(input) => ({ total: (input.nums || []).reduce((a, b) => a + b, 0) })`,
      inputSchema: { type: 'object', properties: { nums: { type: 'array', items: { type: 'number' } } }, required: ['nums'] },
      outputSchema: { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] },
      sampleInputs: [
        { input: { nums: [1, 2, 3] }, isHoldout: false },
        { input: { nums: [10, 20] }, isHoldout: true },
      ],
    });
    expect(l1.tier).toBe('L1_FRAGMENT');

    // 2. Regressed candidate MUST be rejected by Evidence + Holdout Replay Gate!
    await expect(
      engine.promoteToCapsule({
        capabilityId: l1.id,
        candidateSourceCode: `(input) => ({ total: 6 })`, // Overfits sample 1, fails holdout sample 2!
      }),
    ).rejects.toThrow(/replay gate rejected/i);

    // 3. Valid candidate passes 100% replay equivalence -> L2 Capsule
    const { contract: l2, replayReport } = await engine.promoteToCapsule({ capabilityId: l1.id });
    expect(l2.tier).toBe('L2_CAPSULE');
    expect(replayReport.consistencyRate).toBe(1);
    expect(replayReport.holdoutPassed).toBe(1);

    // 4. Promote to L3 Release with Broker enforcement
    const { contract: l3 } = await engine.promoteToRelease({
      capabilityId: l2.id,
      approved: true,
      inputSchema: { type: 'object', properties: { file: { type: 'string' }, secretName: { type: 'string' } }, required: ['file', 'secretName'] },
      outputSchema: { type: 'object', properties: { text: { type: 'string' }, hasTok: { type: 'boolean' } }, required: ['text', 'hasTok'] },
      sourceCode: `async (input, broker) => {
        const text = await broker.fs.read(input.file);
        const tok = broker.secret.get(input.secretName);
        return { text, hasTok: tok.length > 0 };
      }`,
      permissions: {
        fsReadPaths: ['allowed'],
        fsWritePaths: [],
        netHttpsHosts: [],
        secretNames: ['ALLOWED_TOKEN'],
        trustedCommands: [],
        maxMemoryMb: 64,
        timeoutMs: 3000,
      },
    });
    expect(l3.tier).toBe('L3_RELEASE');

    const lease = kernel.acquireLease();
    // Allowed path & allowed secret succeed
    const okRes = await lease.invoke(
      'sum_nums',
      { file: 'allowed/data.txt', secretName: 'ALLOWED_TOKEN' },
      { taskId: 't1', nodeId: 'n1', toolCallId: 'tc1', workspaceDir: tmpDir, runtimeId: 'rt' },
    );
    expect(okRes.output.text).toBe('hello-broker');

    // Unauthorized path traversal blocked 100%
    await expect(
      lease.invoke(
        'sum_nums',
        { file: 'secret.txt', secretName: 'ALLOWED_TOKEN' },
        { taskId: 't1', nodeId: 'n1', toolCallId: 'tc2', workspaceDir: tmpDir, runtimeId: 'rt' },
      ),
    ).rejects.toThrow(/BrokerDenied:fs\.read/);

    // Undeclared secret blocked 100%
    await expect(
      lease.invoke(
        'sum_nums',
        { file: 'allowed/data.txt', secretName: 'OTHER_SECRET' },
        { taskId: 't1', nodeId: 'n1', toolCallId: 'tc3', workspaceDir: tmpDir, runtimeId: 'rt' },
      ),
    ).rejects.toThrow(/BrokerDenied:secret\.get/);

    expect(engine.getBrokerViolations().length).toBe(2);
    await lease.release();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
