import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

it('restores working tools after setup or persistence failures and persists toggles across restart', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-rollback-'));
  const open = async () => {
    const app = new HarnessServerApp({
      dataDir, runtimeId: 'rollback', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test',
    });
    await app.init();
    return app;
  };
  let app = await open();
  cleanups.push(async () => {
    vi.restoreAllMocks();
    await app.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const id = 'core:workspace-search';
  const info = () => app.pluginCenter.listPlugins().find(p => p.id === id);
  const original = info();
  await expect(app.pluginCenter.replacePlugin(id, () => ({
    id, name: 'broken', setup() { throw new Error('setup failed'); },
  }), ['broken'])).rejects.toThrow('setup failed');
  expect(info()).toEqual(original);
  const lease = app.kernel.acquireLease();
  try {
    await fs.writeFile(path.join(dataDir, 'probe.txt'), 'probe');
    const result = await lease.invoke('glob_files', { pattern: 'probe.txt' }, {
      taskId: 't', nodeId: 'n', toolCallId: 'c', workspaceDir: dataDir, runtimeId: 'rollback',
    });
    expect(result.output.matches).toContainEqual(expect.objectContaining({ path: 'probe.txt' }));
  } finally {
    await lease.release();
  }

  const key = 'substrate_plugins_enabled';
  const saved = () => app.store.getSetting<Record<string, boolean>>(key, {})[id];
  const before = saved();
  const write = app.store.setSetting.bind(app.store);
  const spy = vi.spyOn(app.store, 'setSetting').mockImplementationOnce((k, value) => {
    write(k, value);
    throw new Error('write failed');
  });
  await expect(app.pluginCenter.togglePlugin(id, false)).rejects.toThrow('write failed');
  expect(saved()).toBe(before);
  expect(info()).toEqual(original);
  await app.pluginCenter.togglePlugin(id, false);
  spy.mockImplementationOnce(() => undefined);
  await expect(app.pluginCenter.togglePlugin(id, true)).rejects.toThrow('写入校验失败');
  expect(saved()).toBe(false);
  expect(app.kernel.listActiveCapabilities().some(c => c.name === 'glob_files')).toBe(false);
  spy.mockRestore();
  await app.shutdown();
  app = await open();
  expect(info()?.lifecycleState).toBe('unmounted');
  expect(saved()).toBe(false);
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
      plugins: Array<{ id: string; origin: string; enabled: boolean; replaceable: boolean }>;
    };
    for (const plugin of plugins) expect(plugin.origin, plugin.id).toBe('system');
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

      // 4. SSRF protection in web_fetch blocks non-loopback private/metadata addresses
      await expect(
        lease.invoke(
          'web_fetch',
          { url: 'http://169.254.169.254/latest/meta-data/' },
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

  it('automatically reuses DeepSeek LLM provider API key for DeepSeek Search and Fetch APIs', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-agent-ds-web-'));
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'test-ds-web',
      runtimeName: 'Test DeepSeek Web',
      runtimeKind: 'local',
      masterSecret: 'secret-ds-web',
    });
    // Save a DeepSeek LLM provider BEFORE init
    server.store.saveProvider(
      {
        id: 'prov_ds_1',
        name: 'DeepSeek Official',
        kind: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        contextWindow: 128000,
      },
      server.vault.encrypt('sk_ds_shared_key_5678'),
      true,
    );
    await server.init();
    cleanups.push(async () => {
      server.scheduler.stop();
      await server.kernel.shutdown();
      server.store.close();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    });

    // Verify automatic reuse of DeepSeek provider key
    const stRes = await server.app.request('/api/v2/plugins/web-search/settings');
    const { settings } = (await stRes.json()) as {
      settings: { provider: string; configured: boolean; usingSharedDeepSeekKey: boolean; keyHint: string };
    };
    expect(settings.provider).toBe('deepseek');
    expect(settings.configured).toBe(true);
    expect(settings.usingSharedDeepSeekKey).toBe(true);
    expect(settings.keyHint).toBe('sk_d••••5678');

    // Mock DeepSeek /v1/tools/search and /v1/tools/fetch
    const mockDs = http.createServer((req, res) => {
      expect(req.headers.authorization).toBe('Bearer sk_ds_shared_key_5678');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/tools/search') {
        res.end(
          JSON.stringify({
            results: [
              {
                rerank_score: 2.5,
                title: 'DeepSeek V4 Release',
                url: 'https://api-docs.deepseek.com/v4',
                snippet: 'Short snippet',
                summary: 'Detailed DeepSeek summary for LLM',
                site_name: 'DeepSeek Docs',
                authority: 4,
              },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({ title: 'DeepSeek Article', content: '# DeepSeek Article\n\nMarkdown body.' }));
      }
    });
    await new Promise<void>((r) => mockDs.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockDs.close(() => r())));
    const port = (mockDs.address() as { port: number }).port;

    // Point DeepSeek Search & Fetch endpoints to mock (WITHOUT passing any separate apiKey!)
    await server.app.request('/api/v2/plugins/web-search/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', baseUrl: `http://127.0.0.1:${port}/v1/tools/search` }),
    });
    await server.app.request('/api/v2/plugins/web-fetch/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'deepseek', deepseekBaseUrl: `http://127.0.0.1:${port}/v1/tools/fetch` }),
    });
    await server.app.request('/api/v2/plugins/core%3Aweb-search/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });

    const lease = server.kernel.acquireLease();
    try {
      const sRes = await lease.invoke(
        'web_search',
        { query: 'DeepSeek V4', limit: 3 },
        { taskId: 't', nodeId: 'n', toolCallId: '1', workspaceDir: dataDir, runtimeId: 'r' },
      );
      expect(sRes.output.provider).toBe('DeepSeek Search');
      const first = (sRes.output.results as Array<{ title: string; authority: number; snippets: string[] }>)[0];
      expect(first.title).toBe('DeepSeek V4 Release');
      expect(first.authority).toBe(4);
      expect(first.snippets[0]).toContain('Detailed DeepSeek summary');

      const fRes = await lease.invoke(
        'web_fetch',
        { url: 'https://example.com/article' },
        { taskId: 't', nodeId: 'n', toolCallId: '2', workspaceDir: dataDir, runtimeId: 'r' },
      );
      expect(fRes.output.provider).toBe('DeepSeek Fetch');
      expect(fRes.output.content).toContain('# DeepSeek Article');
    } finally {
      await lease.release();
    }
  });
});
