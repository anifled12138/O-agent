import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  PluginBundleLifecycleSummary,
  PluginVersionPruneResult,
  PluginVersionRetentionPolicy,
} from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import type { HeartbeatEngine } from '../src/heartbeat.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeBundle(id: string, version: string, extraHost?: string) {
  return {
    format: 'o-agent-plugin-bundle/v2',
    exportedAt: '2027-01-01T00:00:00.000Z',
    manifest: {
      id,
      name: 'Demo Lifecycle Plugin',
      version,
      description: 'Test bundle ' + version,
      tools: [
        {
          name: 'demo_echo',
          description: 'Echo helper',
          tier: extraHost ? 'L3_RELEASE' : 'L1_FRAGMENT',
          entry: 'tools/echo.js',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          sampleInput: { text: 'hi' },
          ...(extraHost ? { permissions: { netHttpsHosts: [extraHost] } } : {}),
        },
      ],
    },
    files: {
      'tools/echo.js': extraHost
        ? `async (input) => ({ ok: true, v: ${JSON.stringify(version)}, text: input?.text ?? '' })`
        : `(input) => ({ ok: true, v: ${JSON.stringify(version)}, text: input?.text ?? '' })`,
    },
  };
}

async function createApp(dataDir?: string) {
  const dir = dataDir ?? (await mkdtemp(join(tmpdir(), 'o-ver-life-')));
  if (!dataDir) tempDirs.push(dir);
  const app = new HarnessServerApp({
    dataDir: dir,
    runtimeId: 'ver-life-test',
    runtimeName: 'Test',
    runtimeKind: 'local',
    masterSecret: 'test-secret',
  });
  await app.init();
  return { dir, app };
}

async function jsonReq<T>(
  app: HarnessServerApp,
  path: string,
  method = 'GET',
  body?: unknown,
  expectedStatus?: number,
): Promise<{ status: number; data: T }> {
  const res = await app.app.request('/api/v2' + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (expectedStatus !== undefined) {
    expect(res.status).toBe(expectedStatus);
  }
  return { status: res.status, data: (await res.json()) as T };
}

describe('Plugin version lifecycle governance, retention policy and atomic GC', () => {
  it('auto-marks rejected upgrades as pending_delete while keeping normal archived versions intact', async () => {
    const { app } = await createApp();
    try {
      const id = 'ext.demo.retention';
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.0') }, 200);
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.1') }, 200);
      // Escalated upgrade -> pending_approval -> reject -> auto-marked pending_delete (unsatisfactory)
      await jsonReq(
        app,
        '/plugin-bundles/install-version',
        'POST',
        { bundle: makeBundle(id, '1.0.2', 'api.example.com'), approveEscalation: false },
        202,
      );
      await jsonReq(app, `/plugin-bundles/${id}/reject-upgrade`, 'POST', { version: '1.0.2' }, 200);

      const { data } = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        app,
        `/plugin-bundles/${id}/lifecycle`,
      );
      const v100 = data.summary.versions.find((v) => v.version === '1.0.0')!;
      const v101 = data.summary.versions.find((v) => v.version === '1.0.1')!;
      const v102 = data.summary.versions.find((v) => v.version === '1.0.2')!;
      expect(v101.isActive).toBe(true);
      expect(v100.status).toBe('archived');
      expect(v100.deleteAfter).toBeUndefined();
      expect(v100.sizeBytes).toBeGreaterThan(0);
      expect(v102.status).toBe('pending_delete');
      expect(v102.disposition).toBe('unsatisfactory');
      expect(v102.deleteAfter).toBeTruthy();
    } finally {
      await app.shutdown();
    }
  });

  it('supports deprecate, restore, atomic single-version delete, and blocks deleting active version', async () => {
    const { dir, app } = await createApp();
    try {
      const id = 'ext.demo.ops';
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.0') }, 200);
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.1') }, 200);

      // Cannot deprecate or delete active version
      await jsonReq(app, `/plugin-bundles/${id}/versions/1.0.1/deprecate`, 'POST', { reason: 'nope' }, 400);
      await jsonReq(app, `/plugin-bundles/${id}/versions/1.0.1`, 'DELETE', undefined, 400);

      // Deprecate -> restore -> delete archived 1.0.0
      const dep = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        app,
        `/plugin-bundles/${id}/versions/1.0.0/deprecate`,
        'POST',
        { disposition: 'unsatisfactory', reason: 'FAB regression', gracePeriodHours: 24 },
        200,
      );
      expect(dep.data.summary.versions.find((v) => v.version === '1.0.0')).toMatchObject({
        status: 'pending_delete',
        disposition: 'unsatisfactory',
        deprecationReason: 'FAB regression',
      });

      const restored = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        app,
        `/plugin-bundles/${id}/versions/1.0.0/restore`,
        'POST',
        undefined,
        200,
      );
      const restoredVer = restored.data.summary.versions.find((v) => v.version === '1.0.0');
      expect(restoredVer?.status).toBe('archived');
      expect(restoredVer?.deleteAfter).toBeUndefined();

      const versionDir = join(dir, 'plugins', id, 'versions', '1.0.0');
      expect(existsSync(versionDir)).toBe(true);

      const deleted = await jsonReq<{ summary: PluginBundleLifecycleSummary; reclaimedBytes: number }>(
        app,
        `/plugin-bundles/${id}/versions/1.0.0`,
        'DELETE',
        undefined,
        200,
      );
      expect(deleted.data.reclaimedBytes).toBeGreaterThan(0);
      expect(deleted.data.summary.versions.map((v) => v.version)).toEqual(['1.0.1']);
      expect(existsSync(versionDir)).toBe(false);
    } finally {
      await app.shutdown();
    }
  });

  it('rolls back disk archive directory if SQLite deletion fails', async () => {
    const { dir, app } = await createApp();
    try {
      const id = 'ext.demo.rollback';
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.0') }, 200);
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.1') }, 200);

      const versionDir = join(dir, 'plugins', id, 'versions', '1.0.0');
      expect(existsSync(versionDir)).toBe(true);

      const db = app.store.getRawDb();
      db.exec(`CREATE TRIGGER block_version_delete BEFORE DELETE ON plugin_bundle_versions
        BEGIN SELECT RAISE(ABORT, 'simulated sqlite failure'); END`);
      try {
        await jsonReq(app, `/plugin-bundles/${id}/versions/1.0.0`, 'DELETE', undefined, 400);
      } finally {
        db.exec('DROP TRIGGER block_version_delete');
      }

      // Both directory and SQLite row remain intact
      expect(existsSync(versionDir)).toBe(true);
      expect(app.store.plugins.versions(id).some((v) => v.version === '1.0.0')).toBe(true);
    } finally {
      await app.shutdown();
    }
  });

  it('persists retention policy & pending_delete metadata across restart and runs Heartbeat GC', async () => {
    const { dir, app } = await createApp();
    const id = 'ext.demo.gc';
    try {
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.0') }, 200);
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.1') }, 200);
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.2') }, 200);

      // Mark 1.0.0 expired in the past, 1.0.1 in the future
      await jsonReq(
        app,
        `/plugin-bundles/${id}/versions/1.0.0/deprecate`,
        'POST',
        { disposition: 'broken', reason: 'expired', deleteAfter: '2026-01-01T00:00:00.000Z' },
        200,
      );
      await jsonReq(
        app,
        `/plugin-bundles/${id}/versions/1.0.1/deprecate`,
        'POST',
        { disposition: 'unsatisfactory', reason: 'future', deleteAfter: '2099-01-01T00:00:00.000Z' },
        200,
      );
      // Save policy via manage_plugin chat_rule
      const lease = app.kernel.acquireLease();
      try {
        const manageRes = await lease.invoke(
          'manage_plugin',
          {
            action: 'set_retention_policy',
            pluginId: id,
            note: '用户要求保留 1 个旧版，3 天后删',
            rule: { gracePeriodHours: 72, keepArchivedCount: 1, autoPurgeExpired: false },
          },
          { taskId: 't1', nodeId: 'local', toolCallId: 'call1', runtimeId: 'ver-life-test', workspaceDir: dir },
        );
        expect(manageRes.output).toBeTruthy();
      } finally {
        await lease.release();
      }
    } finally {
      await app.shutdown();
    }

    // Restart server and verify persistence
    const { app: restarted } = await createApp(dir);
    try {
      const { data: pol } = await jsonReq<{ policy: PluginVersionRetentionPolicy }>(
        restarted,
        '/plugin-bundles/retention-policy',
      );
      expect(pol.policy.overrides[id]).toMatchObject({
        gracePeriodHours: 72,
        keepArchivedCount: 1,
        autoPurgeExpired: false,
        source: 'chat_rule',
        note: '用户要求保留 1 个旧版，3 天后删',
      });

      const { data: lifeBefore } = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        restarted,
        `/plugin-bundles/${id}/lifecycle`,
      );
      expect(lifeBefore.summary.versions.find((v) => v.version === '1.0.0')).toMatchObject({
        status: 'pending_delete',
        disposition: 'broken',
        deprecationReason: 'expired',
      });

      // Heartbeat respects autoPurgeExpired: false -> does not delete 1.0.0
      const hb = restarted.kernel.getService<{ heartbeat: HeartbeatEngine }>('ops.selfManagement')!.heartbeat;
      await hb.runNow({ manual: true, now: new Date('2027-01-02T00:00:00.000Z') });
      expect(restarted.store.plugins.versions(id).some((v) => v.version === '1.0.0')).toBe(true);

      // Re-enable autoPurgeExpired -> Heartbeat purges expired 1.0.0 and preserves future 1.0.1 & active 1.0.2
      await jsonReq(
        restarted,
        '/plugin-bundles/retention-policy',
        'PUT',
        { overrides: { [id]: { autoPurgeExpired: true, source: 'settings' } } },
        200,
      );
      await hb.runNow({ manual: true, now: new Date('2027-01-02T00:00:00.000Z') });

      const versionsAfter = restarted.store.plugins.versions(id).map((v) => v.version);
      expect(versionsAfter).toEqual(['1.0.2', '1.0.1']);
      expect(existsSync(join(dir, 'plugins', id, 'versions', '1.0.0'))).toBe(false);
    } finally {
      await restarted.shutdown();
    }
  });

  it('emits retentionAlert when non-active versions exceed threshold and respects dismiss until count grows', async () => {
    const { app } = await createApp();
    try {
      const id = 'ext.demo.alert';
      await jsonReq(
        app,
        '/plugin-bundles/retention-policy',
        'PUT',
        { global: { promptWhenArchivedExceeds: 2, source: 'settings' } },
        200,
      );
      for (const v of ['1.0.0', '1.0.1', '1.0.2', '1.0.3']) {
        await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, v) }, 200);
      }

      // 3 archived > threshold 2 -> alert present
      const first = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(app, `/plugin-bundles/${id}/lifecycle`);
      expect(first.data.summary.retentionAlert).toMatchObject({
        pluginId: id,
        archivedCount: 3,
        threshold: 2,
      });

      // Dismiss at count 3 -> alert disappears
      await jsonReq(app, `/plugin-bundles/${id}/retention-dismiss`, 'POST', undefined, 200);
      const dismissed = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        app,
        `/plugin-bundles/${id}/lifecycle`,
      );
      expect(dismissed.data.summary.retentionAlert).toBeUndefined();

      // Another version arrives (4 > 3) -> alert reappears
      await jsonReq(app, '/plugin-bundles/install-version', 'POST', { bundle: makeBundle(id, '1.0.4') }, 200);
      const retriggered = await jsonReq<{ summary: PluginBundleLifecycleSummary }>(
        app,
        `/plugin-bundles/${id}/lifecycle`,
      );
      expect(retriggered.data.summary.retentionAlert?.archivedCount).toBe(4);

      // Prune keeping recent 1 normal archived version
      const pruned = await jsonReq<PluginVersionPruneResult>(
        app,
        '/plugin-bundles/prune',
        'POST',
        { pluginId: id, includeNormalArchived: true, keepArchivedCount: 1, markOnly: false },
        200,
      );
      expect(pruned.data.deleted).toHaveLength(3);
      expect(app.store.plugins.versions(id).map((v) => v.version)).toEqual(['1.0.4', '1.0.3']);
    } finally {
      await app.shutdown();
    }
  });
});
