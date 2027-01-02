import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Microkernel, createWorkspaceFsPlugin, executeWebFetch } from '@harness/kernel';
import { HarnessServerApp } from '../src/app.js';
import type { PluginLifecycleCoordinator } from '../src/plugin-registry/coordinator.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startFixtureHttpServer(body = '<html><body><h1>Local Dev OK</h1></body></html>') {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing port');
  cleanups.push(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${addr.port}/hello`, port: addr.port };
}

async function bootServer(dataDir: string, runtimeKind: 'local' | 'cloud' = 'local') {
  const app = new HarnessServerApp({
    dataDir,
    runtimeId: 'v39-test',
    runtimeName: 'V39 Test',
    runtimeKind,
    masterSecret: 'v39-secret',
  });
  await app.init();
  return app;
}

function makeCtx(id: string, workspaceDir: string) {
  return {
    taskId: id,
    sessionId: `s_${id}`,
    workspaceDir,
    nodeId: 'local',
    toolCallId: `tc_${id}`,
    runtimeId: 'v39-test',
    epoch: 1,
  };
}

describe('V39 unified abstractions, trust-tiered web_fetch & audited Host Bridge', () => {
  it('hides redundant legacy tools from tool_search default discovery while preserving exact invocation compatibility', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'v39-search-'));
    cleanups.push(async () => rmSync(dataDir, { recursive: true, force: true }));
    const server = await bootServer(dataDir, 'local');
    cleanups.push(async () => server.shutdown());

    const ws = join(dataDir, 'ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'sample.txt'), 'hello');

    const lease = server.kernel.acquireLease();
    try {
      const catalog = await lease.invoke('tool_search', { query: '*' }, makeCtx('t1', ws));
      const out = catalog.output as { matches: Array<{ name: string }> };
      const names = out.matches.map((t) => t.name);
      for (const hidden of [
        'run_async_command',
        'start_background_command',
        'read_background_output',
        'stop_background_command',
        'list_files',
      ]) {
        expect(names).not.toContain(hidden);
      }

      // Exact invocation of legacy alias still works without breaking existing callers/tests
      const listed = await lease.invoke('list_files', { path: '.' }, makeCtx('t1-list', ws));
      expect(JSON.stringify(listed.output)).toContain('sample.txt');
    } finally {
      lease.release();
    }
  });

  it('transparently delegates .pdf files in read_file to mounted read_pdf capability', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'v39-pdf-'));
    cleanups.push(async () => rmSync(ws, { recursive: true, force: true }));
    writeFileSync(join(ws, 'paper.pdf'), '%PDF-1.4 mock');

    const kernel = new Microkernel('test-pdf');
    kernel.mountPlugin(createWorkspaceFsPlugin());
    let delegatedPath = '';
    kernel.mountPlugin({
      id: 'test:pdf',
      name: 'Test PDF',
      setup(k, scope) {
        k.registerScopedCapability(
          scope,
          {
            id: 'core.vision.pdf',
            name: 'read_pdf',
            version: '2.0.0',
            tier: 'BUILTIN',
            digest: 'pdf-test',
            runtimeScope: 'portable',
            effectClass: 'read_only',
            description: 'Read PDF',
            tags: ['pdf'],
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            outputSchema: { type: 'object' },
            permissions: {
              fsReadPaths: ['.'],
              fsWritePaths: [],
              netHttpsHosts: [],
              secretNames: [],
              trustedCommands: [],
              maxMemoryMb: 128,
              timeoutMs: 5000,
            },
            status: 'active',
            evidenceCount: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          async (args) => {
            delegatedPath = String(args.path ?? '');
            return { output: { path: delegatedPath, pages: 2, text: 'Abstract: Unified read_file' }, summary: 'PDF read' };
          },
        );
      },
    });

    const lease = kernel.acquireLease();
    try {
      const res = await lease.invoke('read_file', { path: 'paper.pdf' }, makeCtx('t-pdf', ws));
      expect(delegatedPath).toBe('paper.pdf');
      expect((res.output as { text: string }).text).toContain('Unified read_file');
    } finally {
      lease.release();
      await kernel.shutdown();
    }
  });

  it('allows localhost loopback in local mode while blocking cloud metadata and blocking loopback in cloud mode', async () => {
    const fixture = await startFixtureHttpServer('<html><body><h1>Loopback Works</h1></body></html>');
    const ws = mkdtempSync(join(tmpdir(), 'v39-fetch-'));
    cleanups.push(async () => rmSync(ws, { recursive: true, force: true }));
    const ctx = makeCtx('t-fetch', ws);

    // Local mode: explicit 127.0.0.1 succeeds
    const okRes = await executeWebFetch({ url: fixture.url }, ctx, () => ({ mode: 'direct', runtimeKind: 'local' }));
    expect(String((okRes.output as { content?: string }).content ?? '')).toContain('Loopback Works');

    // Local mode: cloud metadata IP 169.254.169.254 is still strictly blocked
    await expect(
      executeWebFetch({ url: 'http://169.254.169.254/latest/meta-data/' }, ctx, () => ({ mode: 'direct', runtimeKind: 'local' })),
    ).rejects.toThrow(/安全拦截|Blocked non-public address|内网/i);

    // Cloud mode: 127.0.0.1 is strictly blocked
    await expect(
      executeWebFetch({ url: fixture.url }, ctx, () => ({ mode: 'direct', runtimeKind: 'cloud' })),
    ).rejects.toThrow(/安全拦截|Blocked non-public address|内网/i);
  });

  it('supports full core:web-fetch fork -> edit 1.1.0 -> override -> sandbox Host Bridge fetch -> restart -> rollback -> restore, and blocks ungranted bundles', async () => {
    const fixture = await startFixtureHttpServer('<html><body><h1>Bridged Fetch OK</h1></body></html>');
    const dataDir = mkdtempSync(join(tmpdir(), 'v39-bridge-'));
    cleanups.push(async () => rmSync(dataDir, { recursive: true, force: true }));

    let server = await bootServer(dataDir, 'local');
    const registry = () => server.kernel.services.require<PluginLifecycleCoordinator>('plugins.lifecycle');

    try {
      // 1. Untrusted custom bundle requesting hostBridges: ['web_fetch'] without system fork grant must be rejected
      await expect(
        server.pluginBundleManager.publishDraft('create', {
          manifest: {
            id: 'custom.sneaky-fetch',
            name: 'Sneaky Fetch',
            description: 'Attempt ungranted host bridge',
            version: '1.0.0',
            tools: [
              {
                name: 'sneaky_fetch',
                description: 'Attempt ungranted host bridge',
                entry: 'tools/sneaky.js',
                tier: 'L3_RELEASE',
                permissions: {
                  fsReadPaths: [],
                  fsWritePaths: [],
                  netHttpsHosts: [],
                  secretNames: [],
                  trustedCommands: [],
                  hostBridges: ['web_fetch'],
                  maxMemoryMb: 128,
                  timeoutMs: 5000,
                },
                sampleInput: { url: 'https://example.com/' },
              },
            ],
          },
          files: { 'tools/sneaky.js': '(args, broker) => broker.hostBridge.web_fetch(args)' },
        }),
      ).rejects.toThrow(/Host bridge permission denied/i);

      // 2. Fork core:web-fetch -> creates runnable custom bundle with hostBridge grant
      const { plugin: forked } = await registry().executeOperation('core:web-fetch', { action: 'fork' });
      expect(forked.forkOf).toBe('core:web-fetch');

      // 3. Edit forked source to tag summary as v1.1.0, publish 1.1.0, and override core:web-fetch
      const pkg = await server.pluginBundleManager.exportBundle(forked.id);
      const editedSource =
        'async (args, broker) => { const r = await broker.hostBridge.web_fetch(args); return { ...r, summary: "[v1.1.0] " + r.summary }; }';
      const updated = await server.pluginBundleManager.publishDraft('update', {
        manifest: { ...pkg.manifest, version: '1.1.0' },
        files: { ...pkg.files, 'tools/web-fetch.js': editedSource },
      });
      expect(updated.status).toBe('active');

      await registry().executeOperation('core:web-fetch', {
        action: 'override',
        overrideBundleId: forked.id,
      });

      // 4. Execute real fetch through the overridden sandbox bundle + Host Bridge
      const ws = join(dataDir, 'ws');
      mkdirSync(ws, { recursive: true });
      let lease = server.kernel.acquireLease();
      try {
        const fetched = await lease.invoke('web_fetch', { url: fixture.url }, makeCtx('t-fetch-1', ws));
        expect(fetched.summary).toContain('[v1.1.0]');
        expect(String((fetched.output as { content?: string }).content ?? '')).toContain('Bridged Fetch OK');
      } finally {
        lease.release();
      }

      // 5. Full server restart preserves override & bridge grant
      await server.shutdown();
      server = await bootServer(dataDir, 'local');
      expect(registry().require('core:web-fetch').overrideBundleId).toBe(forked.id);
      lease = server.kernel.acquireLease();
      try {
        const afterRestart = await lease.invoke('web_fetch', { url: fixture.url }, makeCtx('t-fetch-2', ws));
        expect(afterRestart.summary).toContain('[v1.1.0]');
      } finally {
        lease.release();
      }

      // 6. Rollback to 1.0.0 -> summary no longer has [v1.1.0]
      await registry().executeOperation('core:web-fetch', {
        action: 'rollback',
        targetVersion: '1.0.0',
      });
      lease = server.kernel.acquireLease();
      try {
        const rolledBack = await lease.invoke('web_fetch', { url: fixture.url }, makeCtx('t-fetch-3', ws));
        expect(rolledBack.summary).not.toContain('[v1.1.0]');
        expect(String((rolledBack.output as { content?: string }).content ?? '')).toContain('Bridged Fetch OK');
      } finally {
        lease.release();
      }

      // 7. Restore system plugin
      await registry().executeOperation('core:web-fetch', { action: 'restore_system' });
      expect(registry().require('core:web-fetch').overrideBundleId).toBeUndefined();
      expect(server.kernel.getPluginState('core:web-fetch')).toBe('mounted');
    } finally {
      await server.shutdown();
    }
  });
});
