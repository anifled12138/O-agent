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
it('does not create a missing workspace or register a background process when opening the log fails', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const missing = path.join(ctx.workspaceDir, 'missing');
    await expect(lease.invoke('manage_process', { action: 'start', command: 'echo ready' },
      { ...ctx, workspaceDir: missing })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(ctx.workspaceDir)).toEqual([]);
    expect((await lease.invoke('manage_process', { action: 'list' }, ctx)).output).toEqual({ processes: [] });
  } finally { await cleanup(); }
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

it('streams a large command through plain text artifacts and finds late matches', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    await fs.writeFile(path.join(ctx.workspaceDir, 'generate.cjs'), [
      "process.stdout.write('header\\n' + ('x'.repeat(1024) + '\\n').repeat(5000));",
      "process.stdout.write('y'.repeat(2000) + 'needle-at-end\\n');",
      "process.stderr.write('warning\\n');",
    ].join('\n'));
    const result = await lease.invoke('run_command', { command: 'node generate.cjs', timeoutMs: 900001 }, ctx);
    expect(result.output).toMatchObject({ exitCode: 0, truncated: true });
    expect(result.artifactOutput).toMatch(/^# Metadata\n[\s\S]*\n# STDOUT\nheader\r?\n/);
    expect(result.artifactOutput).toMatch(/needle-at-end\r?\n\n# STDERR\nwarning/);
    const file = '.o-artifacts/command.txt';
    await fs.mkdir(path.join(ctx.workspaceDir, '.o-artifacts'));
    await fs.writeFile(path.join(ctx.workspaceDir, file), result.artifactOutput!);
    const result2 = await lease.invoke('grep_search', { query: 'needle-at-end', path: '.o-artifacts' }, ctx);
    expect(result2.output).toMatchObject({ matches: [{ path: file, text: expect.stringContaining('needle-at-end') }],
      skippedFiles: 0, readErrors: [] });
    const bg = await lease.invoke('manage_process', { action: 'start', command: 'node generate.cjs', waitMs: 10000 }, ctx);
    expect(bg.output).toMatchObject({ closed: true, truncated: true, exitCode: 0 });
    const log = await fs.readFile(path.join(ctx.workspaceDir, String(bg.output.logPath)));
    expect(bg.output.totalBytes).toBe(log.length);
    expect(log.toString()).toContain('header');
    expect(log.toString()).toContain('needle-at-end');
  } finally { await cleanup(); }
});

it('scans raw bytes beyond 10 MiB with exact line cursors and rejects inverted ranges and binary data', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const data = Buffer.from(('a'.repeat(1024) + '\r\n').repeat(11000) + '中文\r\nlast\n');
    const file = path.join(ctx.workspaceDir, 'large');
    await fs.writeFile(file, data);
    const args = { path: 'large', startLine: 11001, endLine: 11002 };
    const { output } = await lease.invoke('read_file', args, ctx);
    expect(output).toMatchObject({ content: '中文\nlast', bytes: data.length, totalLines: 11003 });
    await expect(lease.invoke('read_file', { path: 'large', startLine: 11004 }, ctx)).rejects.toThrow(/EOF/);
    const edited = await lease.invoke('edit_file', { path: 'large', target: 'last', replacement: 'new',
      expectedDigest: output.digest }, ctx);
    expect((await lease.invoke('read_file', args, ctx)).output).toMatchObject({
      content: '中文\nnew', digest: edited.output.digest,
    });
    await fs.writeFile(file, 'test\0binary');
    for (const tool of ['read_file', 'write_file', 'edit_file']) {
      await expect(lease.invoke(tool, { path: 'large', content: '', target: 'test', replacement: '' }, ctx))
        .rejects.toThrow(/Binary/);
    }
    expect(await fs.readFile(file, 'utf8')).toBe('test\0binary');
  } finally { await cleanup(); }
});

it('round trips Chinese PowerShell through read_file and edit_file with the original BOM and CRLF', async () => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const file = path.join(ctx.workspaceDir, 'x.ps1');
    const original = Buffer.from('\uFEFF# 中文\r\nWrite-Output "你好"\r\n');
    await fs.writeFile(file, original);
    const { output } = await lease.invoke('read_file', {path:'x.ps1', endLine:2}, ctx);
    expect(output.content).toBe('# 中文\nWrite-Output "你好"');
    const result = await lease.invoke('edit_file', {path:'x.ps1', target:output.content,
      replacement:'# 测试\nWrite-Output "世界"'}, ctx);
    expect(await fs.readFile(file)).toEqual(Buffer.from('\uFEFF# 测试\r\nWrite-Output "世界"\r\n'));
    expect(result.compensation).toMatchObject({previousContentBase64:original.toString('base64')});
  } finally { await cleanup(); }
});

it.each([
  ['one\r\ntwo\n', 'one\ntwo', 'new\r\nline\n'],
  ['one\r\ntwo\r\none\ntwo\n', 'one\ntwo', 'one\r\ntwo\r\nnew\nline\n'],
  ['one\ntwo\nthree\r\n', 'one\r\ntwo', 'new\nline\nthree\r\n'],
  ['\uFEFFone\r\ntwo', '\uFEFFone', '\uFEFFnew\r\nline\r\ntwo'],
])('prefers strict matches and preserves untouched bytes in %j', async (source, target, expected) => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const file = path.join(ctx.workspaceDir, 'x');
    await fs.writeFile(file, source);
    await lease.invoke('edit_file', {path:'x', target, replacement:'new\nline'}, ctx);
    expect(await fs.readFile(file)).toEqual(Buffer.from(expected));
  } finally { await cleanup(); }
});

it.each([
  [Buffer.from('\uFEFFone\r\ntwo\r\none\r\ntwo\r\n'), 'one\ntwo', /Ambiguous.*lines 1, 3/],
  [Buffer.from('first\nsecond\nWrite-Output "你好"\nlast'), 'Write-Output "您好"', /line 3:[\s\S]*Write-Output "你好"/],
  [Buffer.from([0xff, 65]), 'A', /utf/i],
  [Buffer.from('A\0'), 'A', /Binary/],
] as const)('refuses unsafe edits without touching %j', async (bytes, target, message) => {
  const { ctx, lease, cleanup } = await fixture();
  try {
    const file = path.join(ctx.workspaceDir, 'x');
    await fs.writeFile(file, bytes);
    await expect(lease.invoke('edit_file', {path:'x', target, replacement:'new'}, ctx)).rejects.toThrow(message);
    expect(await fs.readFile(file)).toEqual(bytes);
  } finally { await cleanup(); }
});
