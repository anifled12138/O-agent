import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch } from '@harness/code-intel';
import { manifestHash } from '@harness/dag';
import { Microkernel } from '@harness/kernel';
import { sha256Hex } from '@harness/protocol';
import { RuntimeHookRegistry, type AroundToolContext } from '@harness/runtime';
import { expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { createWorkspaceAttributionPlugin } from '../src/plugins/workspace-attribution.js';
import { HarnessStore } from '../src/store.js';

const sessionId = 'patch-session';
const diff = `--- a/edit.txt
+++ b/edit.txt
@@ -1 +1 @@
-old
+new
--- /dev/null
+++ b/add.txt
@@ -0,0 +1 @@
+added
--- a/remove.txt
+++ /dev/null
@@ -1 +0,0 @@
-gone
diff --git a/from.txt b/to.txt
rename from from.txt
rename to to.txt
`;

function manifest(files: Record<string, string>) {
  return { files, captureStatus: 'complete', skipped: [], workspaceTreeHash: manifestHash(files) };
}

const before = manifest({
  'edit.txt': sha256Hex('old\n'), 'remove.txt': sha256Hex('gone\n'), 'from.txt': sha256Hex('move\n'),
});
const after = manifest({
  'edit.txt': sha256Hex('new\n'), 'add.txt': sha256Hex('added\n'), 'to.txt': sha256Hex('move\n'),
});

async function fixture(onFinish: (cleanup: () => Promise<void>) => void, withTrack2 = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'v27-patch-')));
  const workspaceDir = join(root, 'workspace');
  const db = join(root, 'store.sqlite');
  const server = withTrack2 ? new HarnessServerApp({
    dataDir: join(root, 'data'), runtimeKind: 'local', runtimeId: 'test',
    runtimeName: 'test', masterSecret: 'test-only-secret',
  }) : undefined;
  const store = server?.store ?? new HarnessStore(db);
  const kernel = server?.kernel ?? new Microkernel('test');
  const hooks = server?.runtimeHooks ?? new RuntimeHookRegistry();
  onFinish(async () => {
    if (server) await server.shutdown();
    else {
      await kernel.shutdown();
      store.close();
    }
    await rm(root, { recursive: true, force: true });
  });
  if (server) {
    await server.init();
    expect(hooks.listIds()).toContain('file-evidence:apply_patch');
  } else {
    await kernel.mountPlugin(createWorkspaceAttributionPlugin({ store, hooks, runtimeId: kernel.runtimeId }));
  }
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, 'edit.txt'), 'old\n');
  await writeFile(join(workspaceDir, 'remove.txt'), 'gone\n');
  await writeFile(join(workspaceDir, 'from.txt'), 'move\n');
  const recordChanges = vi.fn<NonNullable<AroundToolContext['recordChanges']>>();
  async function run(invocationId: string, patch: string) {
    const lease = kernel.acquireLease();
    const access: NonNullable<AroundToolContext['access']> = {};
    try {
      return await hooks.runAroundToolExecution({
        sessionId, workspaceDir, invocationId, runId: 'run', stepIndex: 1, stepId: 'step',
        lease, access, recordChanges, isWorkspaceLocal: true,
        toolCall: { id: 'call', name: 'apply_patch', arguments: { patch } },
      }, async () => ({ output: await applyPatch(workspaceDir, patch, access) }));
    } finally {
      await lease.release();
    }
  }
  return { store, db, run, recordChanges, live: () => store.workspace.cas.capture(workspaceDir, true) };
}

it('persists exact patch manifests, reads, writes and delivered effects for all affected paths', async ({ onTestFinished }) => {
  const { db, run, recordChanges, live } = await fixture(onTestFinished);
  await run('patch', diff);
  expect(await live()).toEqual(after);
  const reopened = new HarnessStore(db);
  try {
    const history = reopened.workspace.history(sessionId);
    expect(history).toHaveLength(1);
    const [entry] = history;
    expect(entry).toEqual({
      invocation: 'patch', stepId: 'step', state: 'recorded', before, after, evidence: expect.any(Object),
    });
    const paths = ['add.txt', 'edit.txt', 'from.txt', 'remove.txt', 'to.txt'];
    expect(entry.evidence?.reads.sort()).toEqual(paths);
    expect(entry.evidence?.writes.sort()).toEqual(paths);
    const effects = paths.map(path => ({ path, before: before.files[path], after: after.files[path] }));
    expect(entry.evidence?.effects).toHaveLength(effects.length);
    expect(entry.evidence?.effects).toEqual(expect.arrayContaining(effects));
    expect(recordChanges.mock.calls).toEqual([[entry.evidence?.effects]]);
  } finally {
    reopened.close();
  }
});

it.for([false, true])('propagates a rejected hunk and tracks the retry once (Track 2 mounted: %s)', async (withTrack2, { onTestFinished }) => {
  const { store, run, live, recordChanges } = await fixture(onTestFinished, withTrack2);
  await expect(run('failed', diff.replace('-gone', '-missing'))).rejects.toThrow(/remove\.txt hunk 1/);
  expect(await live()).toEqual(before);
  expect(recordChanges).not.toHaveBeenCalled();
  await run('retry', diff);
  expect(await live()).toEqual(after);
  expect(recordChanges).toHaveBeenCalledTimes(1);
  expect(store.workspace.history(sessionId)).toMatchObject([
    { invocation: 'failed', state: 'recorded', before, after: before, evidence: { writes: [], effects: [] } },
    { invocation: 'retry', state: 'recorded', before, after },
  ]);
});
