import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { saveChannel } from '../src/ops/notifier.js';
import { exportDeclarativeProfile, importDeclarativeProfile, type DeclarativeOAgentProfile } from '../src/profile.js';

const apps = new Set<HarnessServerApp>();
const dirs = new Set<string>();

async function open(dataDir = ':memory:') {
  const app = new HarnessServerApp({
    dataDir, runtimeId: 'profile', runtimeName: 'Profile test', runtimeKind: 'local',
    masterSecret: 'profile-test-only-0123456789abcdef',
  });
  apps.add(app);
  await app.init();
  app.scheduler.stop();
  return app;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps) await app.shutdown();
  apps.clear();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs.clear();
});

function profile(): DeclarativeOAgentProfile {
  return {
    profileVersion: 2, exportedAt: new Date().toISOString(), sourceRuntimeName: 'source',
    plugins: { enabledMap: {} }, mcpServers: [], customTools: [],
    notes: [{ title: 'Guide', tags: ['portable'], content: 'First version', enabled: false }],
    automations: [{ name: 'Digest', cronExpression: '@daily', prompt: 'Summarize', enabled: true }],
  };
}

const tool = {
  name: 'example', description: 'Example', tier: 'L1_FRAGMENT' as const, enabled: true,
  sourceCode: 'return input;', sampleInput: {},
  permissions: {
    fsReadPaths: ['docs'], fsWritePaths: [], netHttpsHosts: [], secretNames: [], trustedCommands: [],
    maxMemoryMb: 0, timeoutMs: 0,
  },
};

it('excludes configured secrets and ciphertext and detaches portable arrays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'profile-export-'));
  dirs.add(directory);
  const app = await open(directory);
  const { store, vault, mcpManager, pluginCenter, toolManager } = app;
  const key = vault.encrypt('provider-private');
  store.saveProvider({
    id: 'demo', name: 'Demo', model: 'test', kind: 'openai-compatible',
    baseUrl: 'https://example.org/v1', contextWindow: Number.MAX_SAFE_INTEGER,
  }, key, true);
  const channel = saveChannel(store.ops, vault, { kind: 'telegram', botToken: 'telegram-private', chatId: 'chat' });
  pluginCenter.updateWebSearchSettings({
    provider: 'custom', apiKey: 'search-private', baseUrl: 'https://user:url-private@example.org/search?key=query-private',
  });
  await mcpManager.upsertServer({
    name: 'Local', transport: 'stdio', command: 'node', args: ['server.js', '--verbose'],
    env: { API_KEY: 'env-private' }, enabled: false,
  });
  await mcpManager.upsertServer({
    name: 'Sensitive', transport: 'stdio', command: 'node', args: ['--token', 'arg-private'], enabled: false,
  });
  await mcpManager.upsertServer({
    name: 'Remote', transport: 'http', url: 'https://example.org/mcp', bearerToken: 'http-private', enabled: false,
  });
  const servers = store.getSetting<{ encryptedEnv?: string; encryptedHeaders?: string }[]>('mcp_servers_config', []);
  const ciphertexts = [
    key, store.ops.get('channels', channel.id)?.encrypted,
    store.getSetting<{ encryptedApiKey?: string }>('plugin_web_search_config', {}).encryptedApiKey,
    servers.find(server => server.encryptedEnv)?.encryptedEnv,
    servers.find(server => server.encryptedHeaders)?.encryptedHeaders,
  ];
  const now = new Date().toISOString();
  store.saveNote({ ...profile().notes[0], id: 'note', createdAt: now, updatedAt: now });
  await toolManager.createTool({ ...tool, tier: 'L3_RELEASE', sourceCode: 'input => input',
    permissions: { fsReadPaths: ['docs'] } });
  // Reuse the same source objects so independent store queries cannot mask aliasing.
  vi.spyOn(store, 'listNotes').mockReturnValue(store.listNotes());
  vi.spyOn(toolManager, 'listPublishedTools').mockReturnValue(toolManager.listPublishedTools());
  vi.spyOn(mcpManager, 'listServers').mockReturnValue(mcpManager.listServers());
  const snapshot = () => exportDeclarativeProfile({ store, pluginCenter, mcpManager, toolManager, runtimeName: 'test' });
  const exported = snapshot();
  const json = JSON.stringify(exported);
  expect(json).not.toMatch(/-private|encrypted|apiKey|botToken/i);
  for (const ciphertext of ciphertexts) {
    expect(ciphertext).toBeTruthy();
    expect(json).not.toContain(ciphertext!);
  }
  expect(exported.plugins.webSearch?.baseUrl).toBe('https://example.org/search');
  const local = (p: DeclarativeOAgentProfile) => p.mcpServers.find(m => m.name === 'Local')!;
  local(exported).args!.push('changed');
  exported.notes[0].tags.push('changed');
  exported.customTools[0].permissions.fsReadPaths.push('changed');
  const fresh = snapshot();
  expect(local(fresh).args).toEqual(['server.js', '--verbose']);
  expect(fresh.notes[0].tags).toEqual(['portable']);
  expect(fresh.customTools[0].permissions.fsReadPaths).toEqual(['docs']);
});

it('restores notes and daily and standard schedules after closing and reopening SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'profile-'));
  dirs.add(dir);
  const app = await open(dir);
  const input = profile();
  input.automations.push({ name: 'Weekly', cronExpression: '0 9 * * 1', prompt: 'Review', enabled: false });
  expect(await importDeclarativeProfile({ ...app, profile: input })).toEqual({
    appliedPlugins: 0, importedTools: 0, importedNotes: 1, importedAutomations: 2, warnings: [], skippedCount: 0,
  });
  await app.shutdown();
  apps.delete(app);
  const restarted = await open(dir);
  expect(restarted.store.listNotes()).toMatchObject(input.notes);
  expect(restarted.store.listScheduledJobs()).toHaveLength(2);
  for (const job of input.automations) {
    expect(restarted.scheduler.listJobs()).toContainEqual(expect.objectContaining(job));
  }
  const again = await importDeclarativeProfile({ ...restarted, profile: input });
  expect(again).toMatchObject({ importedNotes: 0, importedAutomations: 0, skippedCount: 3 });
});

it('reports each skipped entry once, keeps first writes and never echoes thrown credentials', async () => {
  const app = await open();
  const input = profile();
  input.plugins.enabledMap.missing = true;
  input.notes.push({ ...input.notes[0], content: 'Duplicate' });
  input.automations.push({ ...input.automations[0], prompt: 'Duplicate' });
  input.automations.unshift({ ...input.automations[0], name: 'Broken', cronExpression: '@bad-private' });
  input.mcpServers.push({ name: 'Remote', transport: 'http', enabled: true });
  input.customTools.push(tool);
  vi.spyOn(app.toolManager, 'createTool').mockRejectedValue(new Error('Bearer tool-private'));
  const result = await importDeclarativeProfile({ ...app, profile: input });
  expect(result).toMatchObject({
    appliedPlugins: 0, importedTools: 0, importedNotes: 1, importedAutomations: 1, skippedCount: 6,
  });
  expect(result.warnings).toHaveLength(6);
  expect(result.warnings).toEqual(expect.arrayContaining([
    { kind: 'plugin', name: 'missing', reason: expect.stringMatching(/not found/i) },
    { kind: 'tool', name: 'example', reason: expect.stringMatching(/creation failed/i) },
    { kind: 'note', name: 'Guide', reason: expect.stringMatching(/duplicate/i) },
    { kind: 'automation', name: 'Digest', reason: expect.stringMatching(/duplicate/i) },
    { kind: 'automation', name: 'Broken', reason: expect.stringMatching(/invalid cron/i) },
    { kind: 'mcp', name: 'Remote', reason: expect.stringMatching(/endpoints.*credentials.*manually/i) },
  ]));
  expect(JSON.stringify(result)).not.toContain('-private');
  expect(app.store.listNotes()).toMatchObject(profile().notes);
  expect(app.store.listScheduledJobs()).toMatchObject(profile().automations);
  expect(app.mcpManager.listServers()).toEqual([]);
});

it('rolls back unverified writes and permits a subsequent retry', async () => {
  const app = await open();
  vi.spyOn(app.store, 'listNotes').mockReturnValueOnce([]).mockReturnValueOnce([]);
  vi.spyOn(app.store, 'listScheduledJobs').mockReturnValueOnce([]).mockReturnValueOnce([]);
  const result = await importDeclarativeProfile({ ...app, profile: profile() });
  expect(result).toMatchObject({ importedNotes: 0, importedAutomations: 0, skippedCount: 2 });
  expect(app.store.listNotes()).toEqual([]);
  expect(app.store.listScheduledJobs()).toEqual([]);
  expect(await importDeclarativeProfile({ ...app, profile: profile() }))
    .toMatchObject({ importedNotes: 1, importedAutomations: 1, skippedCount: 0 });
});

it('keeps distinct notes when sequential imports share a timestamp', async () => {
  const app = await open();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  const input = profile();
  input.automations = [];
  await importDeclarativeProfile({ ...app, profile: input });
  input.notes[0].title = 'Second guide';
  await importDeclarativeProfile({ ...app, profile: input });
  const notes = app.store.listNotes();
  expect(notes.map(note => note.title).sort()).toEqual(['Guide', 'Second guide']);
  expect(new Set(notes.map(note => note.id)).size).toBe(2);
});

it('rejects unsupported versions before writing anything', async () => {
  const app = await open();
  const invalid = { ...profile(), profileVersion: 1 } as unknown as DeclarativeOAgentProfile;
  await expect(importDeclarativeProfile({ ...app, profile: invalid })).rejects.toThrow(/profileVersion: 2/);
  expect(app.store.listNotes()).toEqual([]);
  expect(app.store.listScheduledJobs()).toEqual([]);
});
