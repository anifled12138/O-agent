import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  BackupExportSummary,
  InboundTriggerView,
  PluginBundleLifecycleSummary,
  PluginPublicSettingsView,
  UiPanelTicketResponse,
} from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';

const AUTH_TOKEN = 'phase2-integration-admin-token';
let dataDir: string;
let server: HarnessServerApp;

async function startServer() {
  server = new HarnessServerApp({
    dataDir,
    runtimeId: 'p2-integration',
    runtimeKind: 'local',
    runtimeName: 'Phase 2 Integration',
    authToken: AUTH_TOKEN,
    masterSecret: 'phase2-integration-master-secret-0001',
  });
  await server.init();
}

async function api<T = unknown>(url: string, method = 'GET', body?: unknown, expectedStatus = 200): Promise<T> {
  const res = await server.app.request(url, {
    method,
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(expectedStatus);
  return json as T;
}

function makeUiBundle(version: string, title: string, htmlBody: string): PortablePluginBundlePackage {
  return {
    format: 'o-agent-plugin-bundle/v2',
    exportedAt: new Date().toISOString(),
    manifest: {
      id: 'ext.p2.combo',
      name: 'P2 Combo UI Plugin',
      version,
      description: 'Cross-track UI + Lifecycle + Settings bundle',
      apiVersion: 2,
      tools: [
        {
          name: 'combo_ping',
          description: 'Echoes version and setting',
          entry: 'tools/ping.js',
          tier: 'L1_FRAGMENT',
        },
      ],
      uiPanels: [
        {
          id: 'main',
          title,
          slot: 'right_drawer_tab',
          renderMode: 'sandbox_html',
          entry: 'ui/index.html',
          permissions: ['read_own_kv', 'write_own_kv', 'invoke_own_tools'],
        },
      ],
      settingsSchema: [
        { key: 'label', label: 'Display Label', type: 'string', default: 'default-label' },
        { key: 'optionalToken', label: 'Optional Token', type: 'secret', required: false },
      ],
    },
    files: {
      'tools/ping.js': `input => ({ pong: true, version: ${JSON.stringify(version)}, input })`,
      'ui/index.html': `<!doctype html><html><body><h1>${htmlBody}</h1></body></html>`,
    },
  };
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'phase2-integration-'));
  await startServer();
  server.store.saveProvider(
    {
      id: 'provider_mock',
      name: 'mock',
      kind: 'mock',
      baseUrl: 'mock://local',
      model: 'mock',
      contextWindow: 128000,
    },
    server.vault.encrypt('mock-api-key'),
    true,
  );
});

afterEach(async () => {
  await server.shutdown();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5 });
});

describe('Phase 2 Cross-Track Integration (Tracks 8B + 9B + 10B + P2-UI)', () => {
  it('installs v2 UI plugin, upgrades via update_ui_plugin_ui, revokes old ticket, rolls back cleanly, and clears optional secrets with null', async () => {
    const v1 = makeUiBundle('1.0.0', 'Combo v1', 'Hello V1');
    const installRes = await api<{ status: string }>('/api/v2/plugin-bundles/install-version', 'POST', {
      bundle: v1,
    });
    expect(installRes.status).toBe('active');

    // Write KV + settings including an optional secret
    await api('/api/v2/ui-panels/ext.p2.combo/kv/theme', 'PUT', { value: { compact: true } });
    const savedSettings = await api<{ settings: PluginPublicSettingsView }>(
      '/api/v2/plugin-bundles/ext.p2.combo/settings',
      'PUT',
      { values: { label: 'Alpha' }, secrets: { optionalToken: 'secret-value-123' } },
    );
    expect(savedSettings.settings.values.label).toBe('Alpha');
    expect(savedSettings.settings.secretHints.optionalToken?.configured).toBe(true);

    // Clear optional secret with null (as sent by PluginSettingsForm.tsx)
    const clearedSettings = await api<{ settings: PluginPublicSettingsView }>(
      '/api/v2/plugin-bundles/ext.p2.combo/settings',
      'PUT',
      { values: { label: 'Beta' }, secrets: { optionalToken: null } },
    );
    expect(clearedSettings.settings.values.label).toBe('Beta');
    expect(clearedSettings.settings.secretHints.optionalToken?.configured).toBe(false);

    // Mint ticket for v1.0.0 and serve HTML
    const t1 = await api<UiPanelTicketResponse>('/api/v2/ui-panels/ext.p2.combo/main/ticket', 'POST', {});
    const res1 = await server.app.request(t1.entryUrl);
    expect(res1.status).toBe(200);
    expect(await res1.text()).toContain('Hello V1');

    // Update UI via Track 8B tool -> auto-bumps immutable SemVer to 1.0.1
    const lease = server.kernel.acquireLease();
    try {
      const updateOut = await lease.invoke(
        'update_ui_plugin_ui',
        {
          pluginId: 'ext.p2.combo',
          files: { 'ui/index.html': '<!doctype html><html><body><h1>Hello V1.0.1</h1></body></html>' },
        },
        {
          taskId: 'p2-test',
          nodeId: 'n1',
          toolCallId: 'call1',
          runtimeId: 'p2-integration',
          workspaceDir: dataDir,
        },
      );
      expect(updateOut.output).toMatchObject({ ok: true, pluginId: 'ext.p2.combo', version: '1.0.1' });
    } finally {
      await lease.release();
    }

    // Old ticket must now be revoked; new ticket serves 1.0.1 HTML
    expect((await server.app.request(t1.entryUrl)).status).toBe(403);
    const t2 = await api<UiPanelTicketResponse>('/api/v2/ui-panels/ext.p2.combo/main/ticket', 'POST', {});
    expect(await (await server.app.request(t2.entryUrl)).text()).toContain('Hello V1.0.1');

    // Roll back to 1.0.0 via Track 9B route -> revokes 1.0.1 ticket, restores V1 HTML, preserves KV & settings
    await api('/api/v2/plugin-bundles/ext.p2.combo/rollback', 'POST', { version: '1.0.0' });
    expect((await server.app.request(t2.entryUrl)).status).toBe(403);
    const t3 = await api<UiPanelTicketResponse>('/api/v2/ui-panels/ext.p2.combo/main/ticket', 'POST', {});
    expect(await (await server.app.request(t3.entryUrl)).text()).toContain('Hello V1');

    const kv = await api<{ item: { value: { compact: boolean } } | null }>('/api/v2/ui-panels/ext.p2.combo/kv/theme');
    expect(kv.item?.value).toEqual({ compact: true });

    const lifecycles = await api<{ items: PluginBundleLifecycleSummary[] }>('/api/v2/plugin-bundles/lifecycle');
    const summary = lifecycles.items.find((x) => x.id === 'ext.p2.combo');
    expect(summary?.activeVersion).toBe('1.0.0');
    expect(summary?.versions.map((v) => v.version)).toEqual(expect.arrayContaining(['1.0.0', '1.0.1']));
  });

  it('aligns Track 10B ops routes with P2-UI contracts: auto-generated webhook secret, log filtering, backup verify, and recycle message', async () => {
    // Create webhook trigger without explicit secret or workspaceDir (exact P2-UI form payload)
    const created = await api<{ trigger: InboundTriggerView; generatedSecret?: string }>(
      '/api/v2/ops/triggers',
      'POST',
      {
        name: 'Auto-signed deploy hook',
        kind: 'webhook',
        promptTemplate: 'Process {{payload}}',
      },
    );
    expect(created.generatedSecret).toMatch(/^whsec_/);
    expect(created.trigger.webhookPath).toBe(`/hooks/${created.trigger.id}`);
    expect(created.trigger.hasSecret).toBe(true);

    // Sign and deliver using the auto-generated secret
    const raw = JSON.stringify({ event: 'deploy', ok: true });
    const ts = String(Math.floor(Date.now() / 1000));
    const delivery = 'deliv-auto-1';
    const sig =
      'sha256=' +
      createHmac('sha256', created.generatedSecret!).update(`${ts}.${delivery}.${raw}`).digest('hex');
    const hookRes = await server.app.request(created.trigger.webhookPath!, {
      method: 'POST',
      body: raw,
      headers: {
        'x-oagent-timestamp': ts,
        'x-oagent-delivery': delivery,
        'x-oagent-signature': sig,
      },
    });
    expect(hookRes.status).toBe(202);

    // Server-side log filtering by level & module
    server.store.ops.log('warn', 'custom_mod', 'sample warning');
    server.store.ops.log('error', 'other_mod', 'sample error');
    const warnLogs = await api<{ logs: Array<{ level: string; module: string }> }>(
      '/api/v2/ops/logs?level=warn&module=custom',
    );
    expect(warnLogs.logs).toHaveLength(1);
    expect(warnLogs.logs[0]).toMatchObject({ level: 'warn', module: 'custom_mod' });

    // Backup export + verify returns both UI contract (ok, verifiedFiles) and backend contract (verified, backup)
    const { backup } = await api<{ backup: BackupExportSummary }>('/api/v2/ops/backup/export', 'POST', {});
    const verified = await api<{
      ok: boolean;
      verified: boolean;
      verifiedFiles: number;
      backup: BackupExportSummary;
    }>('/api/v2/ops/backup/verify', 'POST', { backupId: backup.backupId });
    expect(verified).toMatchObject({ ok: true, verified: true, verifiedFiles: backup.filesCount });

    // Subprocess recycle returns { ok: true, message }
    const timer = server.asyncCoordinator.scheduleTimer({
      sessionId: 'sess_recycle_test',
      durationSeconds: 120,
      prompt: 'noop',
    });
    const recycled = await api<{ ok: boolean; message: string }>(
      `/api/v2/ops/subprocesses/async_task/${encodeURIComponent(timer.id)}/recycle`,
      'POST',
      {},
    );
    expect(recycled.ok).toBe(true);
    expect(recycled.message).toBeTruthy();
  });
});
