import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as kernel from '@harness/kernel';
import { presets, runFanOutSubagents, TaskWorktree, type FanOutService, type FanOutTask } from '@harness/agents';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

let root: string, repo: string, app: HarnessServerApp, session: ChatSession;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
const parent = (name: string) => join(repo, name);
const base = 'export const initial = 1;\n';
const signal = () => AbortSignal.timeout(45_000);
const options = () => ({
  sessionId: session.id, workspaceDir: repo, nodeId: session.executionNodeId,
  parentBudget: { maxSteps: 30, maxTokens: 90_000, timeoutMs: 45_000 },
  authorize: async () => true,
});

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'agents-fanout-')));
  repo = join(root, 'repo');
  app = new HarnessServerApp({ dataDir: root, runtimeId: 'fanout', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test' });
  await app.init();
  const response = await app.app.request('/api/v2/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: repo }),
  });
  session = (await response.json() as { session: ChatSession }).session;
  session.permissionProfile = 'full_auto';
  app.store.saveSession(session);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  for (const name of ['existing.ts', 'shared.ts']) await writeFile(parent(name), base);
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base');
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(git('branch', '--list', 'agents/*')).toBe('');
  } finally {
    await app.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

function reply(name?: string, args: Record<string, unknown> = {}): CompletionResponse {
  return {
    content: name ? '' : 'verified', model: 'test', latencyMs: 1,
    finishReason: name ? 'tool_calls' : 'stop', toolCalls: name ? [{ name, arguments: args, id: name }] : [],
    usage: { promptTokens: 10, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 15 },
  };
}

function edit(file: string, value: string, exit = 0): FanOutTask {
  const command = `node -e "require('node:assert').strictEqual(require('node:fs').readFileSync('${file}','utf8'),'${value}'); console.log('checked'); process.exit(${exit})"`;
  return {
    role: { ...presets[1], allowedTools: ['write_file', 'run_command'] }, prompt: file,
    model: new MockModelClient((_, i) => !i ? reply('write_file', { path: file, content: value })
      : i === 1 ? reply('run_command', { command }) : reply()),
  };
}

it('runs three verified edits concurrently through the host helper and merges them in input order', async () => {
  const dirs = new Set<string>();
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const names = ['a.ts', 'b.ts', 'c.ts'];
  const run = app.kernel.services.require<FanOutService>('agents.fanout');
  const approvals: string[] = [];
  const unsubscribe = app.approvalBroker.subscribe(({ type, approval }) => {
    if (type === 'requested' && approval.toolName === 'run_command') {
      approvals.push(String(approval.args.command));
      app.approvalBroker.resolve(approval.id, 'allow', session.id);
    }
  });
  const result = await run({
    ...options(), tasks: names.map(name => edit(name, 'content-' + name)),
    authorize: async (tool, _, dir) => {
      if (tool.name === 'write_file') {
        dirs.add(dir);
        if (dirs.size === 3) release();
        await barrier;
      }
      return true;
    },
  });
  unsubscribe();
  expect(approvals).toEqual([]);
  expect(result.errors).toEqual([]);
  expect(result.status).toBe('completed');
  expect(dirs.size).toBe(3);
  for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  for (const [i, name] of names.entries()) {
    expect(result.tasks[i]).toMatchObject({
      status: 'completed', tests: [{ exitCode: 0, output: expect.stringContaining('checked') }],
      diff: { patch: expect.stringContaining('+content-' + name) },
      merge: { applied: true, files: [{ relPath: name, additions: 1, deletions: 0, binary: false }] },
    });
    expect(await readFile(parent(name), 'utf8')).toBe('content-' + name);
  }
  expect(git('diff', '--cached', '--name-only')).toBe('');
});

it.each(['atomic_all', 'skip_conflicting'] as const)('protects both overlapping edits under %s', async mergePolicy => {
  const result = await runFanOutSubagents({
    ...options(), kernel: app.kernel, mergePolicy, maxConcurrency: 2,
    tasks: [edit('first.ts', 'safe'), edit('shared.ts', 'one'), edit('shared.ts', 'two')],
  });
  expect(result.status).toBe('failed');
  expect(result.tasks.slice(1).map(t => t.merge?.conflicts)).toEqual([1, 2].map(() => [
    { relPath: 'shared.ts', reason: expect.stringMatching(/overlap/i) },
  ]));
  expect(await readFile(parent('shared.ts'), 'utf8')).toBe(base);
  if (mergePolicy === 'atomic_all') expect(git('status', '--porcelain')).toBe('');
  else expect(await readFile(parent('first.ts'), 'utf8')).toBe('safe');
});

it('preserves staged, unstaged and nested untracked parent bytes and the index on conflict', async () => {
  const local = Buffer.from([0, 1, 255, 13, 10]);
  await writeFile(parent('existing.ts'), local);
  await writeFile(parent('shared.ts'), 'staged');
  git('add', 'shared.ts');
  const tree = new TaskWorktree(repo);
  try {
    await tree.open(signal());
    for (const dir of [repo, tree.dir]) {
      await mkdir(join(dir, 'nested'));
      await writeFile(join(dir, 'nested/new file.ts'), dir);
    }
    for (const name of ['existing.ts', 'shared.ts', 'other.ts']) await writeFile(join(tree.dir, name), 'child');
    const before = git('status', '--porcelain');
    const result = await tree.mergeBack({ rejectDirtyTargets: false });
    expect(result.applied).toBe(false);
    expect(result.conflicts.map(c => c.relPath)).toEqual(['existing.ts', 'nested/new file.ts', 'shared.ts']);
    expect(result.conflicts.every(c => /dirty/i.test(c.reason))).toBe(true);
    expect(git('status', '--porcelain')).toBe(before);
    expect(git('show', ':shared.ts')).toBe('staged');
    expect(await readFile(parent('existing.ts'))).toEqual(local);
    expect(await readFile(parent('nested/new file.ts'), 'utf8')).toBe(repo);
    expect(existsSync(parent('other.ts'))).toBe(false);
  } finally { await tree.rollback(); }
});

it('applies binary files, deletions and text beyond the review limit without touching unrelated edits', async () => {
  const tree = new TaskWorktree(repo);
  const bytes = Buffer.from([0, 255, 0, 128]);
  const text = 'long line\n'.repeat(9000);
  await writeFile(parent('shared.ts'), 'unrelated');
  try {
    await tree.open(signal());
    await unlink(join(tree.dir, 'existing.ts'));
    await writeFile(join(tree.dir, 'blob.bin'), bytes);
    await writeFile(join(tree.dir, 'long.txt'), text);
    expect((await tree.review(signal())).truncated).toBe(true);
    const result = await tree.mergeBack();
    expect(result).toMatchObject({ applied: true, baseSha: git('rev-parse', 'HEAD').trim(), conflicts: [] });
    expect(result.files[0]).toEqual({ relPath: 'blob.bin', binary: true, additions: 0, deletions: 0 });
    expect(await readFile(parent('blob.bin'))).toEqual(bytes);
    expect(await readFile(parent('long.txt'), 'utf8')).toBe(text);
    expect(await readFile(parent('shared.ts'), 'utf8')).toBe('unrelated');
    expect(existsSync(parent('existing.ts'))).toBe(false);
  } finally { await tree.rollback(); }
});

it('blocks hidden edits and checks the patch against ignored files even when status is clean', async () => {
  git('update-index', '--assume-unchanged', 'existing.ts');
  await writeFile(parent('existing.ts'), 'hidden edit');
  const tree = new TaskWorktree(repo);
  try {
    await tree.open(signal());
    await writeFile(join(tree.dir, 'existing.ts'), 'child');
    expect(git('status', '--porcelain')).toBe('');
    expect((await tree.mergeBack()).conflicts[0].relPath).toBe('existing.ts');
    expect(await readFile(parent('existing.ts'), 'utf8')).toBe('hidden edit');
    await writeFile(join(tree.dir, 'existing.ts'), base);
    await writeFile(parent('.gitignore'), 'local.txt\n');
    await writeFile(parent('local.txt'), 'private');
    await writeFile(join(tree.dir, 'local.txt'), 'child');
    const blocked = await tree.mergeBack();
    expect(blocked.conflicts).toContainEqual({ relPath: 'local.txt', reason: 'git apply --check failed' });
    expect(await readFile(parent('local.txt'), 'utf8')).toBe('private');
  } finally { await tree.rollback(); }
});

it('restores every task and new directory if a replacement throws after publishing its file', async () => {
  const replace = kernel.replaceWorkspaceFile;
  let witnessed = false;
  vi.spyOn(kernel, 'replaceWorkspaceFile').mockImplementation(async (file, ...args) => {
    if (file === parent('last.ts') && args[0]) {
      await replace(file, ...args);
      witnessed = await readFile(parent('existing.ts'), 'utf8') === 'modified' && existsSync(parent('dir/new.ts'));
      throw new Error('injected write failure');
    }
    return replace(file, ...args);
  });
  const result = await runFanOutSubagents({
    ...options(), kernel: app.kernel,
    tasks: [edit('existing.ts', 'modified'), edit('dir/new.ts', 'new'), edit('last.ts', 'failure')],
  });
  expect(witnessed).toBe(true);
  expect(result.errors[0]).toContain('injected write failure');
  expect(result.errors[0]).not.toContain('rollback failed');
  expect(result.tasks.every(t => t.merge?.applied === false)).toBe(true);
  expect(await readFile(parent('existing.ts'), 'utf8')).toBe(base);
  expect(existsSync(parent('dir'))).toBe(false);
  expect(git('status', '--porcelain')).toBe('');
});

it('retains failing verification evidence and withholds all patches even if a model claims success', async () => {
  const result = await runFanOutSubagents({
    ...options(), kernel: app.kernel, tasks: [edit('a.ts', 'ok'), edit('b.ts', 'bad', 1)],
  });
  expect(result.status).toBe('failed');
  expect(result.tasks[1].tests[0]).toMatchObject({ exitCode: 1, output: expect.stringContaining('checked') });
  expect(result.tasks[1].diff?.patch).toContain('+bad');
  expect(git('status', '--porcelain')).toBe('');
});

it('limits requests, steps and the shared deadline, and blocks tools denied by either policy', async () => {
  const authorize = vi.fn(async () => false);
  const result = await runFanOutSubagents({
    ...options(), kernel: app.kernel, authorize, parentBudget: { maxSteps: 2, maxTokens: 8000, timeoutMs: 12000 },
    tasks: [edit('parent.ts', 'denied'), { ...edit('role.ts', 'denied'), role: { ...presets[1], allowedTools: ['read_file'] } }],
  });
  expect(result.tasks[0].error).toContain('Permission denied');
  expect(result.tasks[1].error).toContain('白名单');
  expect(authorize).toHaveBeenCalledOnce();
  for (const task of result.tasks) {
    expect(task.budget).toMatchObject({ maxSteps: 1, maxTokens: 4000 });
    expect(task.budget.timeoutMs).toBeLessThanOrEqual(12000);
  }
  const call = vi.fn(() => reply());
  const job = { prompt: 'read', role: { ...presets[0], allowedTools: ['read_file'] }, model: new MockModelClient(call) };
  const limited = await runFanOutSubagents({
    ...options(), kernel: app.kernel, tasks: [job], parentBudget: { maxSteps: 2, maxTokens: 1, timeoutMs: 5000 },
  });
  expect(limited.status).toBe('budget_exhausted');
  expect(call).not.toHaveBeenCalled();
  const timed = await runFanOutSubagents({
    ...options(), kernel: app.kernel, maxConcurrency: 1, parentBudget: { maxSteps: 2, maxTokens: 8000, timeoutMs: 50 },
    tasks: [{ ...job, model: { config: job.model.config, complete: () => new Promise(() => {}) } }, job],
  });
  expect(timed.status).toBe('budget_exhausted');
  expect(call).not.toHaveBeenCalled();
  expect(git('status', '--porcelain')).toBe('');
});

it('enforces the concurrency cap and stops tool loops at the inherited step limit', async () => {
  let active = 0;
  let peak = 0;
  const role = { ...presets[0], allowedTools: ['read_file'] };
  const result = await runFanOutSubagents({
    ...options(), kernel: app.kernel, maxConcurrency: 2,
    parentBudget: { maxSteps: 3, maxTokens: 12_000, timeoutMs: 10_000 },
    tasks: ['one', 'two', 'three'].map(prompt => ({
      role, prompt, model: new MockModelClient(() => reply('read_file', { path: 'existing.ts' })),
    })),
    authorize: async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 30));
      active--;
      return true;
    },
  });
  expect(peak).toBe(2);
  expect(result.status).toBe('budget_exhausted');
  expect(result.tasks.map(t => t.steps)).toEqual([1, 1, 1]);
  expect(result.tasks.every(t => t.error?.includes('max_steps'))).toBe(true);
});
