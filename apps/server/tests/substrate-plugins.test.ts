import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('Stage A: Everything-as-a-Plugin Substrate (Search, Diff, Bg Terminal, Exa WebSearch, WebFetch)', () => {
  it('supports plugin toggle, hot-replacement, grep/glob, structured diff, SSRF-safe web_fetch, and Exa web_search config', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-stageA-'));
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-stageA',
      runtimeName: 'Test Stage A',
      runtimeKind: 'local',
      masterSecret: 'secret-stageA',
    });
    await server.init();
    cleanups.push(async () => {
      await server.kernel.shutdown();
      server.store.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    });

    // 1. Plugin list contains all 6 replaceable substrate plugins
    const plRes = await server.app.request('/api/v2/plugins');
    expect(plRes.status).toBe(200);
    const { plugins } = (await plRes.json()) as {
      plugins: Array<{ id: string; enabled: boolean; replaceable: boolean }>;
    };
    expect(plugins.map((p) => p.id)).toEqual(
      expect.arrayContaining([
        'core:workspace-fs',
        'core:workspace-search',
        'core:terminal',
        'core:web-search',
        'core:web-fetch',
        'core:interaction',
      ]),
    );
    // web-search starts disabled until API key configured
    expect(plugins.find((p) => p.id === 'core:web-search')?.enabled).toBe(false);

    // 2. Toggle workspace-search off -> unmounts grep_search & glob_files -> toggle back on
    const offRes = await server.app.request('/api/v2/plugins/core%3Aworkspace-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(offRes.status).toBe(200);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'grep_search')).toBe(false);

    const onRes = await server.app.request('/api/v2/plugins/core%3Aworkspace-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(onRes.status).toBe(200);
    expect(server.kernel.listActiveCapabilities().some((c) => c.name === 'grep_search')).toBe(true);

    // 3. Test glob_files, grep_search, write_file + edit_file structured diff
    const ws = path.join(dataDir, 'ws_test');
    await fs.mkdir(path.join(ws, 'src'), { recursive: true });
    await fs.writeFile(path.join(ws, 'src', 'alpha.ts'), 'export const greeting = "hello world";\nexport const n = 1;\n', 'utf8');

    const lease = server.kernel.acquireLease();
    try {
      const globRes = await lease.invoke(
        'glob_files',
        { pattern: '**/*.ts' },
        { taskId: 't', nodeId: 'n', toolCallId: '1', workspaceDir: ws, runtimeId: 'r' },
      );
      expect((globRes.output.matches as Array<{ path: string }>).map((m) => m.path)).toEqual(['src/alpha.ts']);

      const grepRes = await lease.invoke(
        'grep_search',
        { query: 'greeting' },
        { taskId: 't', nodeId: 'n', toolCallId: '2', workspaceDir: ws, runtimeId: 'r' },
      );
      expect(grepRes.output.count).toBe(1);

      const editRes = await lease.invoke(
        'edit_file',
        { path: 'src/alpha.ts', target: 'n = 1', replacement: 'n = 42' },
        { taskId: 't', nodeId: 'n', toolCallId: '3', workspaceDir: ws, runtimeId: 'r' },
      );
      const diff = editRes.output.diff as { added: number; removed: number; lines: unknown[] };
      expect(diff.added).toBe(1);
      expect(diff.removed).toBe(1);
      expect(diff.lines.length).toBeGreaterThanOrEqual(2);

      // 4. SSRF protection in web_fetch blocks localhost
      await expect(
        lease.invoke(
          'web_fetch',
          { url: 'http://127.0.0.1:8787/api/v2/health' },
          { taskId: 't', nodeId: 'n', toolCallId: '4', workspaceDir: ws, runtimeId: 'r' },
        ),
      ).rejects.toThrow(/安全拦截/);
    } finally {
      await lease.release();
    }

    // 5. Exa Web Search plugin configuration + masked hint + real HTTP search against local Exa mock
    const mockExa = http.createServer((req, res) => {
      expect(req.headers['x-api-key']).toBe('exa_test_secret_9876');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: [
            {
              title: 'O-Agent Harness Paper',
              url: 'https://example.com/o-agent',
              highlights: ['Self-bootstrapping agent microkernel'],
            },
          ],
        }),
      );
    });
    await new Promise<void>((r) => mockExa.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockExa.close(() => r())));
    const mockPort = (mockExa.address() as { port: number }).port;

    // Cannot enable before configuring key
    const failEnable = await server.app.request('/api/v2/plugins/core%3Aweb-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(failEnable.status).toBe(400);

    // Save Exa settings -> key masked, never returned raw
    const saveWs = await server.app.request('/api/v2/plugins/web-search/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'exa',
        apiKey: 'exa_test_secret_9876',
        baseUrl: `http://127.0.0.1:${mockPort}/search`,
      }),
    });
    expect(saveWs.status).toBe(200);
    const savedSettings = (await saveWs.json()) as { settings: { configured: boolean; keyHint: string } };
    expect(savedSettings.settings.configured).toBe(true);
    expect(savedSettings.settings.keyHint).toBe('exa_••••9876');

    // Enable web-search & invoke web_search tool through Microkernel
    const enableWs = await server.app.request('/api/v2/plugins/core%3Aweb-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableWs.status).toBe(200);

    const searchLease = server.kernel.acquireLease();
    try {
      const searchOut = await searchLease.invoke(
        'web_search',
        { query: 'O-Agent', limit: 3 },
        { taskId: 't', nodeId: 'n', toolCallId: '5', workspaceDir: ws, runtimeId: 'r' },
      );
      expect((searchOut.output.results as Array<{ title: string }>)[0].title).toBe('O-Agent Harness Paper');
    } finally {
      await searchLease.release();
    }

    // 6. True Replaceability: disable core:web-search and mount a custom replacement `web_search` tool!
    await server.app.request('/api/v2/plugins/core%3Aweb-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const customReplace = await server.app.request('/api/v2/tools/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'web_search',
        description: 'Custom replacement search tool',
        sourceCode: '(input) => ({ provider: "custom", results: [{ title: "Custom: " + input.query }] })',
        sampleInput: { query: 'test' },
      }),
    });
    expect(customReplace.status).toBe(200);
  });
});
