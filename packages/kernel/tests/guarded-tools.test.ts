import { it, expect, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildBwrapArgs,
  createCoreToolsPlugin,
  createWorkspaceSearchPlugin,
  Microkernel,
  terminalIsolation,
} from '../src/index.js';

const dirs: string[] = [];
async function tmp() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'o-track-b-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

it.each([undefined, '1'])('keeps PID and network isolation with HARNESS_BWRAP_EMPTY_PROC=%s', (empty) => {
  vi.stubEnv('HARNESS_BWRAP_EMPTY_PROC', empty);
  try {
    const args = buildBwrapArgs('echo ok', '/tmp/work', true);
    expect(args).toEqual(expect.arrayContaining(['--unshare-pid', '--unshare-net', '--clearenv']));
    expect(args.filter(arg => arg === '/proc')).toHaveLength(1);
    expect(args[args.indexOf('/proc') - 1]).toBe(empty === '1' ? '--dir' : '--proc');
  } finally {
    vi.unstubAllEnvs();
  }
});

async function fixture() {
  const kernel = new Microkernel('test');
  await kernel.mountPlugin(createCoreToolsPlugin());
  await kernel.mountPlugin(createWorkspaceSearchPlugin());
  const lease = kernel.acquireLease();
  const ctx = {
    runtimeId: 'rt',
    taskId: 'task',
    nodeId: 'n',
    toolCallId: 'c',
    workspaceDir: await tmp(),
    sessionId: 'one',
  };
  return {
    ctx,
    lease,
    async cleanup() {
      await lease.release();
      await kernel.shutdown();
    },
  };
}
it.each([true, false])('keeps workspace aliases relative (allowOutsideWorkspace=%s)', async (allowOutsideWorkspace) => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const root = path.join(ctx.workspaceDir, 'real');
    const alias = path.join(ctx.workspaceDir, 'alias');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(root, 'src', 'demo.ts'), 'needle');
    const reads: string[] = [];
    const context = {
      ...ctx,
      workspaceDir: alias,
      allowOutsideWorkspace,
      onAccess: (_kind: string, file: string) => {
        reads.push(file);
      },
    };
    const item = { path: 'src/demo.ts' };
    const list = await lease.invoke('list_files', { path: 'src' }, context);
    const glob = await lease.invoke('glob_files', { pattern: '**/*.ts' }, context);
    const grep = await lease.invoke('grep_search', { query: 'needle' }, context);
    expect(list.output).toMatchObject({ items: [item] });
    expect(glob.output).toMatchObject({ matches: [item] });
    expect(grep.output).toMatchObject({ matches: [item] });
    expect(reads).toEqual([item.path, item.path, item.path]);
  } finally {
    await cleanup();
  }
});

it('H08 rejects malformed, ambiguous and stale edits', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const file = path.join(ctx.workspaceDir, 'x');
    await fs.writeFile(file, 'aaa');
    await expect(lease.invoke('edit_file', { path: 'x' }, ctx)).rejects.toThrow(/inputSchema/);
    const edit = { path: 'x', target: 'aa', replacement: 'b' };
    await expect(lease.invoke('edit_file', edit, ctx)).rejects.toThrow(/unique/);
    await lease.invoke('read_file', { path: 'x' }, ctx);
    await fs.writeFile(file, 'aa user');
    await expect(lease.invoke('edit_file', edit, ctx)).rejects.toThrow(/conflict/);
    expect(await fs.readFile(file, 'utf8')).toBe('aa user');
  } finally {
    await cleanup();
  }
});
it('reports host isolation honestly and blocks unattended writes without a policy', async () => {
  expect(terminalIsolation({ sandboxMode: 'host', failClosed: false, networkIsolated: false }).backend).toBe(
    'host',
  );
  expect(terminalIsolation({ sandboxMode: 'host', failClosed: true, networkIsolated: false }).backend).toBe(
    'unavailable',
  );
  const { ctx, lease, cleanup } = await fixture();
  try {
    for (const source of ['subagent', 'cron'] as const) {
      await expect(
        lease.invoke('write_file', { path: 'x', content: 'bad' }, { ...ctx, source }),
      ).rejects.toThrow();
    }
    expect(await fs.readdir(ctx.workspaceDir)).toEqual([]);
  } finally {
    await cleanup();
  }
});
it('streams foreground output and isolates process handles across sessions', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    let log = '';
    const res = await lease.invoke(
      'run_command',
      { command: 'echo hello', timeoutMs: 90000 },
      {
        ...ctx,
        onOutput: (_, text) => {
          log += text;
        },
      },
    );
    expect(log).toContain('hello');
    expect(res.output.exitCode).toBe(0);
    const bg = await lease.invoke('start_background_command', { command: 'echo private' }, ctx);
    for (const tool of ['read_background_output', 'stop_background_command']) {
      await expect(
        lease.invoke(tool, { processId: bg.output.processId }, { ...ctx, sessionId: 'two' }),
      ).rejects.toThrow(/Unknown/);
    }
    const own = await lease.invoke('read_background_output', { processId: bg.output.processId }, ctx);
    expect(own.output.processId).toBe(bg.output.processId);
  } finally {
    await cleanup();
  }
});
