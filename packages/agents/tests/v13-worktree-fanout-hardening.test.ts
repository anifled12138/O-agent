import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BudgetExceeded, presets, runFanOutSubagents, TaskWorktree } from '@harness/agents';
import { Microkernel } from '@harness/kernel';
import { MockModelClient, type CompletionResponse } from '@harness/provider';

let base: string, repo: string, initial: string, kernel: Microkernel;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
const link = (target: string, name: string) => symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir');
const trees = new Set<TaskWorktree>();

beforeEach(async () => {
  kernel = new Microkernel('fanout-test');
  base = await realpath(await mkdtemp(join(tmpdir(), 'agents-hardening-')));
  repo = join(base, 'repo');
  await mkdir(repo);
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
  initial = git('worktree', 'list', '--porcelain');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await kernel.shutdown();
  for (const tree of trees) await tree.rollback();
  trees.clear();
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function clean() {
  expect(git('worktree', 'list', '--porcelain')).toBe(initial);
  expect(git('branch', '--list', 'agents/*')).toBe('');
  for (const tree of trees) expect(lstatSync(tree.dir, { throwIfNoEntry: false })).toBeUndefined();
}

async function open(root = repo) {
  const tree = new TaskWorktree(root);
  trees.add(tree);
  await tree.open(new AbortController().signal);
  expect(tree.dir).toBe(await realpath(tree.dir));
  return tree;
}

it('merges both spellings of a repository and verifies both parent files', async () => {
  const alias = join(base, 'alias');
  await link(repo, alias);
  const a = await open(alias);
  const b = await open();
  await writeFile(join(a.dir, 'a.txt'), 'first');
  await writeFile(join(b.dir, 'b.txt'), 'second');
  const results = await TaskWorktree.mergeBatch([a, b], 'atomic_all');
  expect(results.map(r => r.applied)).toEqual([true, true]);
  expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('first');
  expect(await readFile(join(repo, 'b.txt'), 'utf8')).toBe('second');
  await a.rollback();
  await b.rollback();
  clean();
});

it('clears registration and branch after external checkout deletion', async () => {
  const tree = await open();
  await rm(tree.dir, { recursive: true });
  expect(git('worktree', 'list', '--porcelain')).toContain(tree.branch);
  await tree.rollback();
  clean();
});

it('detaches nested junctions or symlinks without removing their targets', async () => {
  const tree = await open();
  const external = join(base, 'external');
  await mkdir(external);
  await writeFile(join(external, 'keep'), 'untouched');
  await mkdir(join(tree.dir, 'build'));
  await link(external, join(tree.dir, 'build', 'cache'));
  await tree.rollback();
  expect(await readFile(join(external, 'keep'), 'utf8')).toBe('untouched');
  clean();
});

const partial: CompletionResponse = {
  content: 'partial', toolCalls: [], finishReason: 'length', model: 'test', latencyMs: 0,
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
};

function batch(model: MockModelClient) {
  const original = TaskWorktree.prototype.open;
  vi.spyOn(TaskWorktree.prototype, 'open').mockImplementation(function (this: TaskWorktree, signal) {
    trees.add(this);
    return original.call(this, signal);
  });
  return {
    sessionId: 'test', workspaceDir: repo, nodeId: 'local', kernel, maxConcurrency: 1,
    tasks: ['first', 'queued'].map(prompt => ({ prompt, role: presets[1], model })),
    authorize: async () => false, parentBudget: {},
  };
}

it('cancels active and queued jobs without allocating a queued checkout', async () => {
  const caller = new AbortController();
  const model = new MockModelClient(() => {
    caller.abort();
    throw new Error('model interrupted');
  });
  const rollback = vi.spyOn(TaskWorktree.prototype, 'rollback');
  const result = await runFanOutSubagents({ ...batch(model), signal: caller.signal });
  expect(result.status).toBe('cancelled');
  expect(result.tasks.map(t => t.status)).toEqual(['cancelled', 'cancelled']);
  expect(result.tasks.map(t => t.steps)).toEqual([1, 0]);
  expect(trees.size).toBe(1);
  expect(rollback).toHaveBeenCalledTimes(1);
  clean();
});

it('exhausts the shared step budget and removes every checkout', async () => {
  const result = await runFanOutSubagents({
    ...batch(new MockModelClient(() => partial)), parentBudget: { maxSteps: 1 },
  });
  expect(result.status).toBe('budget_exhausted');
  expect(result.tasks.map(t => t.status)).toEqual(['budget_exhausted', 'budget_exhausted']);
  expect(result.tasks.map(t => t.steps)).toEqual([1, 0]);
  clean();
});

it('wakes a parallel token waiter when the caller aborts an in-flight request', async () => {
  const caller = new AbortController();
  const model = new MockModelClient(() => {
    caller.abort(new BudgetExceeded('caller stopped'));
    return partial;
  });
  const options = batch(model);
  // Each CJK prompt fits alone but needs more than half the shared allowance.
  const maxTokens = Math.floor(model.config.contextWindow / options.tasks.length);
  const tasks = options.tasks.map(() => ({ role: presets[0], prompt: '测'.repeat(maxTokens), model }));
  const result = await runFanOutSubagents({
    ...options, tasks, maxConcurrency: tasks.length, parentBudget: { maxTokens }, signal: caller.signal,
  });
  expect(result.status).toBe('cancelled');
  expect(result.tasks.map(t => t.status)).toEqual(['cancelled', 'cancelled']);
  expect(result.tasks.map(t => t.steps)).toEqual([1, 0]);
  clean();
});

it('propagates parent timeout to interrupted and queued jobs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const timeoutMs = 1;
  const model = new MockModelClient(() => {
    vi.advanceTimersByTime(timeoutMs);
    // Restore real timers immediately so rollback retries on slower Windows CI runners never deadlock on fake delay().
    vi.useRealTimers();
    return partial;
  });
  const result = await runFanOutSubagents({ ...batch(model), parentBudget: { timeoutMs } });
  expect(result.status).toBe('budget_exhausted');
  expect(result.tasks.map(t => t.status)).toEqual(['budget_exhausted', 'budget_exhausted']);
  expect(result.tasks.map(t => t.steps)).toEqual([1, 0]);
  expect(trees.size).toBe(1);
  clean();
});

it('classifies a budget exception thrown before executeTask enters its try block', async () => {
  const model = new MockModelClient(() => partial);
  Object.defineProperty(model, 'config', { get() { throw new BudgetExceeded('max_total_tokens'); } });
  const result = await runFanOutSubagents(batch(model));
  expect(result.status).toBe('budget_exhausted');
  expect(result.tasks.map(t => t.status)).toEqual(['budget_exhausted', 'budget_exhausted']);
  clean();
});
