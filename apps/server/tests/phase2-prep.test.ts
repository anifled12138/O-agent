import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretVault } from '@harness/provider';
import { ApprovalBroker } from '../src/approval.js';
import { InteractionBroker } from '../src/interaction.js';
import { HarnessServerApp } from '../src/app.js';

describe('Phase 2 Prep architecture decoupling foundations', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps Phase 2 protocol API contracts 100% browser-safe (zero node:* imports)', () => {
    const apiDir = path.resolve(import.meta.dirname, '../../../packages/protocol/src/api');
    for (const file of ['ui-plugins.ts', 'plugin-lifecycle.ts', 'ops.ts', 'index.ts']) {
      const src = readFileSync(path.join(apiDir, file), 'utf8');
      expect(src).not.toMatch(/from\s+['"]node:/);
      expect(src).not.toMatch(/require\(['"]node:/);
    }
  });

  it('persists scoped plugin KV with quota enforcement and supports SecretVault rotation', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'o-agent-p2-prep-'));
    tempDirs.push(dataDir);

    const oldVault = new SecretVault('old-master-secret-32-chars-minimum');
    const legacyCipher = oldVault.encrypt('feishu-webhook-secret');
    const newVault = new SecretVault('new-master-secret-32-chars-minimum', ['old-master-secret-32-chars-minimum']);
    expect(newVault.decryptDetailed(legacyCipher)).toEqual({
      plaintext: 'feishu-webhook-secret',
      usedFallback: true,
    });
    const rotated = newVault.reencrypt(legacyCipher);
    expect(rotated.changed).toBe(true);
    const strictNewVault = new SecretVault('new-master-secret-32-chars-minimum');
    expect(strictNewVault.decrypt(rotated.ciphertext)).toBe('feishu-webhook-secret');

    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'local_p2',
      runtimeName: 'Phase 2 Prep',
      runtimeKind: 'local',
      masterSecret: 'new-master-secret-32-chars-minimum',
    });
    await server.init();
    try {
      const saved = server.store.plugins.kvSet('ext.demo', 'filters', { active: true });
      expect(saved.value).toEqual({ active: true });
      expect(server.store.plugins.kvGet('ext.demo', 'filters')?.value).toEqual({ active: true });
      expect(() => server.store.plugins.kvSet('ext.demo', 'huge', 'x'.repeat(200), 64)).toThrow(/配额/);
      expect(server.store.plugins.kvDelete('ext.demo', 'filters')).toBe(true);
      expect(server.store.plugins.kvGet('ext.demo', 'filters')).toBeUndefined();
    } finally {
      await server.shutdown();
    }
  });

  it('notifies ApprovalBroker and InteractionBroker subscribers without blocking resolution', async () => {
    const approvals = new ApprovalBroker();
    const interactions = new InteractionBroker();
    const events: string[] = [];

    const unsubA = approvals.subscribe((ev) => {
      events.push(`appr:${ev.type}:${ev.approval.toolName}`);
      throw new Error('observer crash must be isolated');
    });
    const unsubQ = interactions.subscribe((ev) => {
      events.push(`q:${ev.type}:${ev.question.question}`);
    });

    const ac = new AbortController();
    const { approval, promise: apprPromise } = approvals.request(
      { sessionId: 's1', toolCallId: 'c1', toolName: 'run_command', args: { command: 'echo 1' }, reason: 'ask' },
      ac.signal,
    );
    expect(approvals.listAll().map((a) => a.id)).toContain(approval.id);
    expect(approvals.resolve(approval.id, 'allow', 's1')).toBe(true);
    expect(await apprPromise).toBe('allow');

    const { question, promise: qPromise } = interactions.ask(
      { sessionId: 's1', toolCallId: 'c2', question: 'Deploy?', options: ['Yes', 'No'], allowCustom: false },
      ac.signal,
    );
    expect(interactions.listAll().map((q) => q.id)).toContain(question.id);
    expect(interactions.answer(question.id, 'Yes', 's1')).toBe(true);
    expect(await qPromise).toBe('Yes');

    unsubA();
    unsubQ();
    expect(events).toEqual([
      'appr:requested:run_command',
      'appr:resolved:run_command',
      'q:asked:Deploy?',
      'q:answered:Deploy?',
    ]);
  });

  it('loads v2 plugin bundles with uiPanels/settingsSchema and notifies subscribers', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'o-agent-p2-bundle-'));
    tempDirs.push(dataDir);
    const server = new HarnessServerApp({
      dataDir,
      runtimeId: 'local_p2_b',
      runtimeName: 'Phase 2 Bundle',
      runtimeKind: 'local',
      masterSecret: 'phase2-master-secret-32-characters-long',
    });
    await server.init();
    const seen: string[] = [];
    const unsub = server.pluginBundleManager.subscribe((ev) => seen.push(`${ev.kind}:${ev.pluginId}`));
    try {
      const loaded = await server.pluginBundleManager.importBundle({
        format: 'o-agent-plugin-bundle/v2',
        exportedAt: new Date().toISOString(),
        manifest: {
          id: 'ext.ui-sample',
          name: 'UI Sample',
          version: '1.0.0',
          apiVersion: 2,
          engineVersion: '>=2.2.0',
          description: 'Sample v2 bundle',
          uiPanels: [
            {
              id: 'panel-1',
              title: 'Sample Panel',
              slot: 'right_drawer_tab',
              renderMode: 'sandbox_html',
              entry: 'ui/index.html',
              permissions: ['read_session_meta', 'notify_toast'],
            },
          ],
          settingsSchema: [
            { key: 'apiEndpoint', label: 'Endpoint', type: 'string', required: true },
          ],
        },
        files: {
          'ui/index.html': '<!doctype html><html><body>Hello</body></html>',
        },
      });
      expect(loaded.apiVersion).toBe(2);
      expect(loaded.uiPanels).toHaveLength(1);
      expect(loaded.settingsSchema).toHaveLength(1);
      expect(server.pluginBundleManager.getBundle('ext.ui-sample')?.version).toBe('1.0.0');
      expect(seen).toContain('loaded:ext.ui-sample');
    } finally {
      unsub();
      await server.shutdown();
    }
  });
});
