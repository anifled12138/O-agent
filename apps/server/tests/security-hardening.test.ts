import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPublicUrl,
  buildBwrapArgs,
  buildSanitizedEnv,
  createWorkspaceFsPlugin,
  isPrivateIp,
  Microkernel,
  safeResolveReal,
} from '@harness/kernel';
import { restoreWorkspaceSnapshot } from '@harness/dag';
import { HostResourceBroker, runBrokeredCapability } from '@harness/sandbox';
import { LEGACY_DEV_MASTER_SECRET, loadOrCreateMasterSecret, SecretVault } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';

async function mkTmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('Batch 1: Security & Stability Hardening', () => {
  it('blocks zip-slip ../ path traversal in restoreWorkspaceSnapshot', async () => {
    const dir = await mkTmpDir('oagent-snap-');
    try {
      await expect(
        restoreWorkspaceSnapshot(dir, {
          '../escaped.txt': Buffer.from('pwned').toString('base64'),
        }),
      ).rejects.toThrow(/越界|非法/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks lexical traversal and preserves $& / $$ literally in edit_file', async () => {
    const dir = await mkTmpDir('oagent-fs-');
    try {
      await expect(safeResolveReal(dir, '../outside.txt')).rejects.toThrow(/越界/);

      const kernel = new Microkernel('test_fs');
      await kernel.mountPlugin(createWorkspaceFsPlugin());
      const lease = kernel.acquireLease();
      try {
        await lease.invoke(
          'write_file',
          { path: 'sample.ts', content: 'const x = "OLD";\n' },
          { taskId: 't1', nodeId: 'n1', toolCallId: 'c1', workspaceDir: dir, runtimeId: 'test_fs' },
        );
        await lease.invoke(
          'edit_file',
          { path: 'sample.ts', target: '"OLD"', replacement: '"$& $$ $\' $`"' },
          { taskId: 't1', nodeId: 'n1', toolCallId: 'c2', workspaceDir: dir, runtimeId: 'test_fs' },
        );
        const content = await fs.readFile(path.join(dir, 'sample.ts'), 'utf8');
        expect(content).toBe('const x = "$& $$ $\' $`";\n');
      } finally {
        await lease.release();
        await kernel.shutdown();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks IPv6 [::1], IPv4-mapped IPv6, CGNAT, and fail-closed DNS in web_fetch SSRF checks', async () => {
    expect(isPrivateIp('[::1]')).toBe(true);
    expect(isPrivateIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateIp('::ffff:7f00:1')).toBe(true);
    expect(isPrivateIp('::ffff:169.254.169.254')).toBe(true);
    expect(isPrivateIp('100.64.0.1')).toBe(true);
    expect(isPrivateIp('fe90::1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);

    await expect(assertPublicUrl('http://[::1]:8787/api/v2/health')).rejects.toThrow(/安全拦截/);
    await expect(assertPublicUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/安全拦截/);
    await expect(assertPublicUrl('http://nonexistent.invalid.oagent.test/')).rejects.toThrow(/安全拦截/);
  });

  it('sanitizes secret env vars and strengthens bwrap isolation flags', () => {
    const clean = buildSanitizedEnv({
      PATH: '/usr/bin',
      HARNESS_AUTH_TOKEN: 'secret-token',
      HARNESS_MASTER_SECRET: 'secret-master',
      DEEPSEEK_API_KEY: 'sk-1234',
      OPENAI_API_KEY: 'sk-5678',
      SAFE_VAR: 'hello',
    });
    expect(clean.PATH).toBe('/usr/bin');
    expect(clean.SAFE_VAR).toBe('hello');
    expect(clean.HARNESS_AUTH_TOKEN).toBeUndefined();
    expect(clean.HARNESS_MASTER_SECRET).toBeUndefined();
    expect(clean.DEEPSEEK_API_KEY).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();

    const args = buildBwrapArgs('echo hi', '/tmp/ws', true);
    expect(args).toContain('--clearenv');
    expect(args).toContain('--unshare-ipc');
    expect(args).toContain('--unshare-uts');
    expect(args).toContain('--new-session');
    expect(args).toContain('--unshare-net');
  });

  it('runs L3 brokered capability in isolated Worker and preemptively terminates infinite loops', async () => {
    const dir = await mkTmpDir('oagent-l3-');
    try {
      await fs.writeFile(path.join(dir, 'data.txt'), 'hello-broker', 'utf8');
      const broker = new HostResourceBroker('cap_l3_test', dir, {
        fsReadPaths: ['.'],
        fsWritePaths: [],
        netHttpsHosts: [],
        secretNames: [],
        trustedCommands: [],
        maxMemoryMb: 64,
        timeoutMs: 2000,
      });

      const okRes = await runBrokeredCapability({
        sourceCode: 'async (input, broker) => { const txt = await broker.fs.read(input.file); return { txt }; }',
        input: { file: 'data.txt' },
        broker,
        timeoutMs: 3000,
      });
      expect(okRes.output.txt).toBe('hello-broker');

      // Synchronous infinite loop MUST be killed by Worker timeout without hanging the event loop!
      await expect(
        runBrokeredCapability({
          sourceCode: '(input, broker) => { while (true) {} }',
          input: {},
          broker,
          timeoutMs: 400,
        }),
      ).rejects.toThrow(/timed out/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('generates per-install random master secret while transparently decrypting legacy keys', async () => {
    const dir = await mkTmpDir('oagent-vault-');
    try {
      const legacyVault = new SecretVault(LEGACY_DEV_MASTER_SECRET);
      const legacyCipher = legacyVault.encrypt('sk-legacy-real-key');

      const { masterSecret, fallbackSecrets } = loadOrCreateMasterSecret(dir);
      expect(masterSecret).not.toBe(LEGACY_DEV_MASTER_SECRET);
      expect(masterSecret.length).toBeGreaterThanOrEqual(64);

      const modernVault = new SecretVault(masterSecret, fallbackSecrets);
      expect(modernVault.decrypt(legacyCipher)).toBe('sk-legacy-real-key');
      const freshCipher = modernVault.encrypt('sk-fresh-key');
      expect(modernVault.decrypt(freshCipher)).toBe('sk-fresh-key');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces strict CORS, timing-safe auth, and cross-session approval scoping', async () => {
    const server = new HarnessServerApp({
      dataDir: ':memory:',
      runtimeId: 'test_sec',
      runtimeName: 'Test Security',
      runtimeKind: 'local',
      authToken: 'tok_super_secret_123',
      masterSecret: 'unit-test-secret',
    });
    await server.init();
    try {
      // Unauthenticated health reports authRequired: true
      const h1 = await server.app.request('/api/v2/health');
      expect(((await h1.json()) as { authRequired: boolean }).authRequired).toBe(true);

      // Authenticated health (Electron webRequest pattern) reports authRequired: false
      const h2 = await server.app.request('/api/v2/health', {
        headers: { Authorization: 'Bearer tok_super_secret_123' },
      });
      expect(((await h2.json()) as { authRequired: boolean }).authRequired).toBe(false);

      // Evil external origin gets no Access-Control-Allow-Origin
      const evilCors = await server.app.request('/api/v2/health', {
        headers: { Origin: 'https://evil.example.com' },
      });
      expect(evilCors.headers.get('access-control-allow-origin')).toBeFalsy();

      // Localhost origin is allowed
      const localCors = await server.app.request('/api/v2/health', {
        headers: { Origin: 'http://127.0.0.1:5173' },
      });
      expect(localCors.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');

      // Cross-session approval resolve is rejected
      const ctrl = new AbortController();
      const { approval } = server.approvalBroker.request(
        {
          sessionId: 'sess_owner',
          toolCallId: 'tc_1',
          toolName: 'run_command',
          args: { command: 'rm -rf x' },
          reason: 'dangerous',
        },
        ctrl.signal,
      );
      const wrongSess = await server.app.request(`/api/v2/sessions/sess_other/approvals/${approval.id}`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_super_secret_123',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ decision: 'allow' }),
      });
      expect(wrongSess.status).toBe(404);
      ctrl.abort();
    } finally {
      await server.shutdown();
    }
  });
});
