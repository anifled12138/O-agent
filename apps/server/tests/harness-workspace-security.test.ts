import { vi } from 'vitest';
import { it, expect, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const dirs: string[] = [];
async function tmp() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'o-track-b-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore } from '../src/store-workspace.js';
import { WorkspaceCAS } from '@harness/dag';
import { evaluateToolApproval } from '../src/approval.js';
import { Microkernel, createWorkspaceFsPlugin } from '@harness/kernel';
import { HarnessStore } from '../src/store.js';
import { ToolWorkshopManager } from '../src/tool-manager.js';
import { BootstrapEngine } from '@harness/bootstrap';
import { SecretVault } from '@harness/provider';

it('H03 does not repeat an uncertain invocation on restart', async () => {
  const root = await tmp();
  const file = path.join(await tmp(), 'effects.sqlite');
  const cas = new WorkspaceCAS(await tmp());
  const before = await cas.capture(root);
  const db = new DatabaseSync(file);
  new WorkspaceStore(db, cas).begin('s', 'operation', 'write', before);
  await fs.appendFile(path.join(root, 'log'), 'one');
  db.close();
  const next = new DatabaseSync(file);
  try {
    const journal = new WorkspaceStore(next, cas);
    expect(journal.history('s')[0].state).toBe('uncertain');
    expect(() => journal.begin('s', 'operation', 'write', before)).toThrow();
    expect(await fs.readFile(path.join(root, 'log'), 'utf8')).toBe('one');
    journal.finish('s', 'operation', await cas.capture(root), []);
    expect(journal.history('s')[0].evidence?.writes).toEqual(['log']);
  } finally {
    next.close();
  }
});
it.each([false, true])('H06 retains login.ts and invalidates readers (keepTarget=%s)', async (keepTarget) => {
  const root = await tmp();
  const cas = new WorkspaceCAS(await tmp());
  const steps = ['A', 'B', 'C', 'D', 'E'].map((id) => ({
    id,
    title: id,
    status: 'done' as const,
    dependsOn: id === 'A' ? [] : [id === 'E' ? 'D' : 'A'],
  }));
  const kernel = new Microkernel('test');
  await kernel.mountPlugin(createWorkspaceFsPlugin());
  const lease = kernel.acquireLease();
  const db = new DatabaseSync(path.join(await tmp(), 'journal.db'));
  const journal = new WorkspaceStore(db, cas);
  try {
    const ctx = { sessionId: 's', taskId: 't', nodeId: 'n', runtimeId: 'rt', workspaceDir: root };
    for (const [i, name] of ['base', 'login.ts', 'register.ts', 'reader', 'test'].entries()) {
      if (name === 'reader') {
        await journal.invoke(
          lease,
          'D',
          'read_file',
          { path: 'register.ts' },
          { ...ctx, toolCallId: 'read' },
        );
      }
      await journal.invoke(
        lease,
        steps[i].id,
        'write_file',
        { path: name, content: 'contents ' + name },
        { ...ctx, toolCallId: 'write' + i },
      );
    }
    await fs.writeFile(path.join(root, 'register.ts'), 'user');
    await expect(journal.rewrite('s', 'conflict', root, steps, 'C', 'redo')).rejects.toThrow(/conflict/);
    expect(await fs.readFile(path.join(root, 'register.ts'), 'utf8')).toBe('user');
    await fs.writeFile(path.join(root, 'register.ts'), 'contents register.ts');
    const result = await journal.rewrite('s', 'rewrite-c', root, steps, 'C', 'redo', keepTarget);
    if (keepTarget) {
      expect(result.invalidatedIds).toEqual(['D', 'E']);
      expect((await fs.readdir(root)).sort()).toEqual(['base', 'login.ts', 'register.ts']);
      expect(await fs.readFile(path.join(root, 'login.ts'), 'utf8')).toBe('contents login.ts');
      expect(result.updatedSteps[2].status).toBe('done');
      return;
    }
    expect(result.invalidatedIds).toEqual(['C', 'D', 'E']);
    expect(await fs.readFile(path.join(root, 'login.ts'), 'utf8')).toBe('contents login.ts');
    expect((await fs.readdir(root)).sort()).toEqual(['base', 'login.ts']);
    expect(result.updatedSteps[1].status).toBe('done');
    await journal.rewrite('s', 'rewrite-b', root, result.updatedSteps, 'B', 'redo');
    expect(await fs.readdir(root)).toEqual(['base']);
  } finally {
    await lease.release();
    await kernel.shutdown();
    db.close();
  }
});
it('honors deny precedence, cron and untrusted tools', () => {
  expect(evaluateToolApproval('workspace_auto', 'echo_upper', {}).decision).toBe('ask');
  expect(
    evaluateToolApproval('workspace_auto', 'run_command', { command: 'echo test' }, undefined, {
      source: 'cron',
    }).decision,
  ).toBe('deny');
  expect(
    evaluateToolApproval('workspace_auto', 'write_file', { path: 'src/a' }, undefined, {
      rules: [{ decision: 'allow' }, { decision: 'deny', pathPrefix: 'src' }],
    }).decision,
  ).toBe('deny');
});

it('H11/H12 rejects constant output, verifies multiple cases and preserves the working version', async () => {
  const dir = await tmp();
  const store = new HarnessStore(path.join(dir, 'test.sqlite'));
  const kernel = new Microkernel('workshop');
  const mgr = new ToolWorkshopManager(
    kernel,
    new BootstrapEngine(kernel),
    store,
    dir,
    new SecretVault('test-only'),
  );
  const assertions = [
    { input: { x: 1 }, expected: { y: 2 } },
    { input: { x: 2 }, expected: { y: 4 } },
  ];
  try {
    const { tool } = await mgr.createTool({
      name: 'double',
      sourceCode: 'input=>({y:2})',
      sampleInput: { x: 1 },
      description: 'double',
    });
    await expect(mgr.promoteTool(tool.id, { assertions })).rejects.toThrow(/assertion/);
    await mgr.updateTool(tool.id, { sourceCode: 'input=>({y:input.x*2})' });
    await mgr.promoteTool(tool.id, { assertions });
    await expect(mgr.updateTool(tool.id, { sourceCode: 'input=>({y:999})' })).rejects.toThrow(/差分回放/);
    vi.spyOn(store, 'saveCustomTool').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    await expect(mgr.updateTool(tool.id, { sourceCode: 'input=>({y:input.x+input.x})' })).rejects.toThrow(
      /storage unavailable/,
    );
    await expect(
      mgr.updateTool(tool.id, { sourceCode: 'input=>{throw new Error("bad")}' }),
    ).rejects.toThrow();
    const lease = kernel.acquireLease();
    try {
      const r = await lease.invoke(
        'double',
        { x: 7 },
        { workspaceDir: dir, taskId: 't', nodeId: 'n', toolCallId: 'c', runtimeId: 'rt' },
      );
      expect(r.output.y).toBe(14);
      expect(store.getCustomTool(tool.id)?.tier).toBe('L2_CAPSULE');
      expect(mgr.listAllTools().find((t) => t.id === tool.id)).toMatchObject({
        trust: 'Verified',
        stats: { successes: 1, failures: 0 },
      });
    } finally {
      await lease.release();
    }
    const secret = await mgr.createTool({
      name: 'secret_probe',
      description: 'check credential',
      tier: 'L3_RELEASE',
      permissions: { secretNames: ['probe'] },
      sourceCode:
        "(input,broker)=>({valid:input.check ? broker.secret.get('probe') === 'test-fixture' : false})",
    });
    mgr.setSecret(secret.tool.id, 'probe', 'test-fixture');
    const fresh = new ToolWorkshopManager(
      kernel,
      new BootstrapEngine(kernel),
      store,
      dir,
      new SecretVault('test-only'),
    );
    expect((await fresh.testTool(secret.tool.id, { input: { check: true } })).output).toEqual({
      valid: true,
    });
  } finally {
    await kernel.shutdown();
    store.close();
  }
});
