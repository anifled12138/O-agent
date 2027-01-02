import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PluginBundleLifecycleSummary, PluginPublicSettingsView, PluginUpgradePreview } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { LoadedPluginBundleView, PortablePluginBundlePackage } from '../src/plugin-bundle.js';
import { satisfiesVersion } from '../src/plugins/extensions/track9-plugin-lifecycle.js';

const id = 'ext:governed';
const api = '/api/v2/plugin-bundles';
const item = '/' + encodeURIComponent(id);
const secret = 'credential-sentinel-4dac';
let dataDir: string;
let server: HarnessServerApp;

async function start() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'test-9b', runtimeName: '9B',
    runtimeKind: 'local', masterSecret: 'test-master-key-plugin-lifecycle' });
  await server.init();
}

beforeEach(async () => {
  vi.stubEnv('O_AGENT_ENGINE_VERSION', '2.3.0');
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-plugin-lifecycle-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await server.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

function bundle(version: string, elevated = false): PortablePluginBundlePackage {
  return {
    format: 'o-agent-plugin-bundle/v2', exportedAt: new Date().toISOString(),
    manifest: {
      id, name: 'Lifecycle demo', version, description: 'test', apiVersion: 2, engineVersion: '>=2.2.0 <3.0.0',
      tools: [{ name: 'version_probe', entry: 'tools/index.js', description: 'probe',
        tier: elevated ? 'L3_RELEASE' : 'L1_FRAGMENT',
        permissions: elevated ? { fsReadPaths: ['docs'], fsWritePaths: ['out'], netHttpsHosts: ['example.org'],
          secretNames: ['apiKey'] } : {} }],
      uiPanels: [{ id: 'panel', title: 'Panel', slot: 'settings_tab', renderMode: 'sandbox_html',
        entry: 'ui/index.html', permissions: elevated ? ['notify_toast', 'read_own_kv'] : ['notify_toast'] }],
      settingsSchema: [
        { key: 'name', label: 'Name', type: 'string', required: true, min: 2, max: 10 },
        { key: 'limit', label: 'Limit', type: 'number', min: 1, max: 10, default: 5 },
        { key: 'active', label: 'Active', type: 'boolean', default: false },
        { key: 'region', label: 'Region', type: 'enum', options: [{ label: 'EU', value: 'eu' }] },
        { key: 'apiKey', label: 'API Key', type: 'secret', required: true },
      ],
    },
    files: {
      'tools/index.js': elevated
        ? `(input, broker) => ({ version: "${version}", name: input.settings.name, limit: broker.settings.limit,
          frozen: Object.isFrozen(input.settings), length: broker.secret.get("apiKey").length,
          echo: input.echo ? broker.secret.get("apiKey") : null })`
        : `() => ({ version: "${version}" })`,
      'ui/index.html': '<main>demo</main>', 'assets/unused.txt': 'included in hash',
    },
  };
}

interface Reply {
  status: string;
  bundle: LoadedPluginBundleView;
  items: PluginBundleLifecycleSummary[];
  preview: PluginUpgradePreview;
  summary: PluginBundleLifecycleSummary;
  settings: PluginPublicSettingsView;
  error: string;
}

async function request(url: string, body?: unknown, status = 200, method = body ? 'POST' : 'GET') {
  const res = await server.app.request(api + url, { method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  expect(text).not.toContain(secret);
  expect(res.status, text).toBe(status);
  return JSON.parse(text) as Reply;
}

const install = (pkg: PortablePluginBundlePackage, status = 200) => request('/install-version', { bundle: pkg }, status);
const settings = { values: { name: 'alpha', limit: 7, active: true, region: 'eu' }, secrets: { apiKey: secret } };
async function invoke(args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke('version_probe', args, {
      taskId: 'task', nodeId: 'local', toolCallId: 'call', runtimeId: 'test-9b', workspaceDir: dataDir,
    })).output;
  } finally { await lease.release(); }
}

it('previews without writes, gates all grants, approves, rolls back and checks every archived file', async () => {
  const events: string[] = [];
  server.pluginBundleManager.subscribe(event => events.push(event.kind));
  const root = path.join(dataDir, 'plugins', 'ext_governed', 'versions');
  await request('/preview-upgrade', { bundle: bundle('1.0.0') });
  expect(await fs.readdir(path.join(dataDir, 'plugins'))).toEqual([]);
  expect((await request('/lifecycle')).items).toEqual([]);
  const first = await install(bundle('1.0.0'));
  expect(first.bundle.sourceDir).toBe(path.join(root, '1.0.0'));
  expect(first.summary.versions[0].digestSha256).toMatch(/^[0-9a-f]{64}$/);
  expect((await invoke()).version).toBe('1.0.0');
  await install(bundle('1.1.0'));
  const epoch = server.kernel.currentEpoch;
  const target = bundle('1.2.0', true);
  const { preview } = await request('/preview-upgrade', { bundle: target });
  expect(preview.requiresApproval).toBe(true);
  expect(preview.permissionDiff).toMatchObject({ addedFsReadPaths: ['docs'], addedFsWritePaths: ['out'],
    addedNetHttpsHosts: ['example.org'], addedSecretNames: ['apiKey'],
    tierUpgrades: [{ toolName: 'version_probe', from: 'L1_FRAGMENT', to: 'L3_RELEASE' }],
    addedUiPermissions: [{ panelId: 'panel', permissions: ['read_own_kv'] }] });
  expect((await install(target, 202)).status).toBe('pending_approval');
  await request('/import', { bundle: target }, 400);
  await request(item + '/rollback', { version: '1.2.0' }, 400);
  expect(server.kernel.currentEpoch).toBe(epoch);
  expect((await invoke()).version).toBe('1.1.0');
  expect((await request(item + '/lifecycle')).summary.pendingUpgrade?.version).toBe('1.2.0');
  await request(item + '/settings', settings, 200, 'PUT');
  const approved = await request(item + '/approve-upgrade', { version: '1.2.0' });
  expect(approved.summary.activeVersion).toBe('1.2.0');
  await expect(invoke()).rejects.toThrow();
  await request(item + '/settings', settings, 200, 'PUT');
  expect(await invoke({ settings: { name: 'spoof' } })).toMatchObject({ version: '1.2.0', name: 'alpha',
    limit: 7, length: secret.length, frozen: true });
  await expect(invoke({ echo: true })).rejects.toThrow(/受保护/);
  await request(item + '/rollback', { version: '1.0.0' });
  expect(events).toEqual(['loaded', 'upgraded', 'upgraded', 'rolled_back']);
  expect((await invoke()).version).toBe('1.0.0');
  await fs.writeFile(path.join(root, '1.1.0', 'assets', 'unused.txt'), 'tampered');
  expect((await request(item + '/rollback', { version: '1.1.0' }, 400)).error).toContain('SHA-256');
  expect((await invoke()).version).toBe('1.0.0');
  await server.shutdown();
  await start();
  expect((await invoke()).version).toBe('1.0.0');
  expect((await request(item + '/settings')).settings.secretHints.apiKey.configured).toBe(true);
  await request(item + '/rollback', { version: '1.2.0' });
  expect((await invoke()).length).toBe(secret.length);
});

it('validates typed values, preserves encrypted secrets on PUT, persists and purges only the target plugin', async () => {
  await install(bundle('1.0.0', true));
  const put = (body: unknown, status = 400) => request(item + '/settings', body, status, 'PUT');
  await put({ values: { name: 'ok' } });
  for (const invalid of [{ name: 'a' }, { name: ' ' }, { name: false }, { limit: 0 }, { limit: 11 },
    { active: 1 }, { region: 'us' }, { apiKey: secret }, { other: true }])
    await put({ ...settings, values: { ...settings.values, ...invalid } });
  await put({ ...settings, secrets: { apiKey: 123 } });
  expect(server.store.plugins.settings(id).updatedAt).toBeUndefined();
  const { settings: saved } = await put(settings, 200);
  expect(saved.secretHints.apiKey).toEqual({ configured: true, hint: '••••••••' });
  expect(saved.values).toEqual(settings.values);
  const row = server.store.plugins.db.prepare('SELECT * FROM plugin_bundle_settings WHERE plugin_id=?').get(id)!;
  expect(JSON.stringify(row)).not.toContain(secret);
  expect(String(row.encrypted_secrets_json)).toContain('enc:v1:');
  await put({ values: { name: 'beta' } }, 200);
  expect(await invoke()).toMatchObject({ name: 'beta', limit: 5, length: secret.length });
  expect(JSON.stringify(await server.pluginBundleManager.exportBundle(id))).not.toContain(secret);
  server.store.plugins.kvSet(id, 'state', { n: 1 });
  server.store.plugins.kvSet('ext.other', 'state', 'retained');
  await server.shutdown();
  await start();
  expect(await invoke()).toMatchObject({ name: 'beta', limit: 5, length: secret.length });
  expect((await request('/lifecycle')).items[0].kvBytesUsed).toBeGreaterThan(0);
  await request(item + '/data', undefined, 200, 'DELETE');
  expect(server.store.plugins.kvUsageBytes(id)).toBe(0);
  expect(server.store.plugins.kvGet('ext.other', 'state')?.value).toBe('retained');
  expect(server.store.plugins.settings(id).updatedAt).toBeUndefined();
  expect((await request(item + '/settings')).settings.secretHints.apiKey.configured).toBe(false);
  await expect(invoke()).rejects.toThrow();
});

it('rejects incompatible engines, strict SemVer errors and unavailable or conflicting dependencies', async () => {
  expect(satisfiesVersion('0.2.9', '^0.2.1')).toBe(true);
  expect(satisfiesVersion('0.3.0', '^0.2.1')).toBe(false);
  expect(satisfiesVersion('0.0.2', '^0.0.1')).toBe(false);
  expect(satisfiesVersion('1.2.3+build', '~1.2.0 >=1.2.3 <1.3.0')).toBe(true);
  expect(satisfiesVersion('1.2.3-rc.10', '>=1.2.3-rc.2 <1.2.3')).toBe(true);
  for (const version of ['01.2.3', '1.0', '1.0.0-01', '1.0.0/../x']) await install(bundle(version), 400);
  const incompatible = bundle('1.0.0');
  incompatible.manifest.engineVersion = '^3.0.0';
  expect((await install(incompatible, 409)).preview.compatible).toBe(false);
  expect(['incompatible', 'pending_delete']).toContain((await request(item + '/lifecycle')).summary.versions[0].status);
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  await install(bundle('1.1.0'));
  const downstream = bundle('1.0.0');
  downstream.manifest.id = 'consumer';
  downstream.manifest.tools = [];
  downstream.manifest.requires = [id + '@^1.0.0', 'service:async.coordinator'];
  await install(downstream);
  await install(bundle('2.0.0'), 409);
  const missing = bundle('1.1.1');
  missing.manifest.requires = ['missing'];
  await install(missing, 409);
  expect((await invoke()).version).toBe('1.1.0');
  expect(server.kernel.getPluginState('consumer')).toBe('mounted');
});

it('restores runtime and SQLite selection after a failed rollback and rejects unapproved archives', async () => {
  await install(bundle('1.0.0'));
  await install(bundle('1.1.0'));
  await install(bundle('1.2.0', true), 202);
  await request(item + '/reject-upgrade', { version: '1.2.0' });
  await request(item + '/approve-upgrade', { version: '1.2.0' }, 400);
  await request(item + '/rollback', { version: '1.2.0' }, 400);
  const mount = vi.spyOn(server.kernel, 'mountPlugin').mockRejectedValueOnce(new Error('mount injected'));
  await request(item + '/rollback', { version: '1.0.0' }, 400);
  expect(mount).toHaveBeenCalledTimes(2);
  expect(server.kernel.getPluginState(id)).toBe('mounted');
  expect((await invoke()).version).toBe('1.1.0');
  vi.spyOn(server.store, 'setSetting').mockImplementationOnce(() => { throw new Error('db injected'); });
  await request(item + '/rollback', { version: '1.0.0' }, 400);
  expect((await invoke()).version).toBe('1.1.0');
  expect(server.store.plugins.versions(id).filter(v => v.isActive).map(v => v.version)).toEqual(['1.1.0']);
});

it('migrates the complete flat directory, preserves exports and retains full archived version history', async () => {
  await server.shutdown();
  const dir = path.join(dataDir, 'plugins', 'ext_governed');
  const flat = bundle('1.0.0');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(flat.manifest));
  for (const [key, data] of Object.entries(flat.files)) {
    await fs.mkdir(path.dirname(path.join(dir, key)), { recursive: true });
    await fs.writeFile(path.join(dir, key), data);
  }
  await start();
  expect((await invoke()).version).toBe('1.0.0');
  expect((await server.pluginBundleManager.exportBundle(id)).files).toEqual(flat.files);
  await expect(fs.stat(path.join(dir, 'plugin.json'))).rejects.toThrow();
  for (let patch = 1; patch <= 7; patch++) await install(bundle('1.0.' + patch));
  const versions = (await request(item + '/lifecycle')).summary.versions;
  expect(versions.filter(v => v.status === 'archived')).toHaveLength(7);
  expect((await fs.readdir(path.join(dir, 'versions'))).sort()).toEqual(versions.map(v => v.version).sort());
  const overwrite = bundle('1.0.7');
  overwrite.files['tools/index.js'] = '() => ({changed:true})';
  await install(overwrite, 400);
  expect((await invoke()).version).toBe('1.0.7');
  await server.pluginBundleManager.deleteBundle(id);
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  expect(server.store.plugins.versions(id)).toEqual([]);
  await expect(fs.stat(dir)).rejects.toThrow();
});


it('keeps disabled prerequisites suspended across restart, then resumes in dependency order', async () => {
  await install(bundle('1.0.0'));
  const consumer = bundle('1.0.0');
  consumer.manifest.id = 'a.consumer';
  consumer.manifest.tools = [];
  consumer.manifest.requires = [id + '@~1.0.0'];
  await install(consumer);
  await server.pluginBundleManager.toggleBundle(id, false);
  expect(server.kernel.getPluginState('a.consumer')).toBe('suspended');
  await server.shutdown();
  await start();
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  expect(server.kernel.getPluginState('a.consumer')).toBe('suspended');
  await server.pluginBundleManager.toggleBundle(id, true);
  expect(server.kernel.getPluginState('a.consumer')).toBe('mounted');
  expect((await invoke()).version).toBe('1.0.0');
});

it('keeps unapproved versions inert after restart and verifies disk on approval and startup', async () => {
  await install(bundle('1.0.0'));
  await install(bundle('1.1.0', true), 202);
  await server.shutdown();
  await start();
  expect((await invoke()).version).toBe('1.0.0');
  const root = path.join(dataDir, 'plugins', 'ext_governed', 'versions');
  await fs.writeFile(path.join(root, '1.1.0', 'ui', 'index.html'), 'changed');
  await request(item + '/approve-upgrade', { version: '1.1.0' }, 400);
  expect((await invoke()).version).toBe('1.0.0');
  await server.shutdown();
  await fs.writeFile(path.join(root, '1.0.0', 'extra.txt'), 'unexpected');
  await start();
  expect(server.kernel.getPluginState(id)).toBe('unmounted');
  expect(server.store.plugins.version(id, '1.0.0').status).toBe('quarantined');
  await install(bundle('1.2.0', true), 202);
});

it('serializes installs and forbids path aliases, directory collisions and non-boolean approval', async () => {
  const [first, second] = await Promise.all([
    server.pluginBundleManager.installVersion(bundle('1.0.0')),
    server.pluginBundleManager.installVersion(bundle('1.1.0')),
  ]);
  expect(first.status).toBe('active');
  expect(second.status).toBe('active');
  expect((await invoke()).version).toBe('1.1.0');
  for (const name of ['../outside', 'x/../../outside', 'x\\..\\outside', 'PLUGIN.JSON', 'tools/index.js:stream']) {
    const bad = bundle('1.2.0');
    bad.files[name] = 'changed';
    await install(bad, 400);
  }
  const collision = bundle('1.2.0');
  collision.manifest.id = 'ext_governed';
  await install(collision, 400);
  await request('/install-version', { bundle: bundle('1.2.0', true), approveEscalation: 'false' }, 400);
  expect(server.store.plugins.versions(id)).toHaveLength(2);
  const result = await request('/install-version', { bundle: bundle('1.2.0', true), approveEscalation: true });
  expect(result.bundle.version).toBe('1.2.0');
  expect(server.store.plugins.versions(id).filter(v => v.isActive)).toHaveLength(1);
});
