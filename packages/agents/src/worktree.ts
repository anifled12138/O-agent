import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { applyTransaction, snapshot, type Change } from './transaction.js';

async function git(cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = spawn('git', ['--no-optional-locks', '-c', 'core.hooksPath=', '-c', 'core.quotePath=false', ...args],
    { cwd, windowsHide: true, signal, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', diagnostics = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  return new Promise<string>((resolve, reject) => {
    let failure: Error | undefined;
    child.on('error', error => { failure = error; });
    child.on('close', code => {
      if (failure || code !== 0) reject(failure ?? new Error(diagnostics || 'git exited ' + code));
      else resolve(output);
    });
  });
}

function canonical(file: string) {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

// Windows junctions must be detached before handing the checkout to Git.
// Inspect the link itself, including dangling links and a replaced checkout root.
async function detachLinks(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    try {
      await unlink(file);
    } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        await rmdir(file);
      } else {
        throw error;
      }
    }
  } else if (stat?.isDirectory()) {
    for (const entry of await readdir(file, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.isSymbolicLink()) await detachLinks(path.join(file, entry.name));
    }
  }
}

const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color',
  '--src-prefix=a/', '--dst-prefix=b/', '--ignore-submodules=none'];

export interface WorktreeMergeResult {
  applied: boolean;
  baseSha: string;
  files: Array<{ relPath: string; additions: number; deletions: number; binary: boolean }>;
  conflicts: Array<{ relPath: string; reason: string }>;
  error?: string;
}

export type MergePolicy = 'atomic_all' | 'skip_conflicting';
export interface WorktreeMergeOptions {
  signal?: AbortSignal;
  /** Dirty targets are always protected, even when false. */
  rejectDirtyTargets?: boolean;
}

function overlaps(left: string, right: string) {
  const a = process.platform === 'win32' ? left.toLowerCase() : left;
  const b = process.platform === 'win32' ? right.toLowerCase() : right;
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

// Each task owns a fresh branch. Never reset, stage or clean the parent checkout.
export class TaskWorktree {
  readonly key = randomUUID();
  private directory = path.join(tmpdir(), 'o-sub-' + this.key);
  get dir() { return this.directory; }
  readonly branch = 'agents/' + this.key;
  private base = '';
  private added = false;

  private root: string;
  constructor(root: string) { this.root = path.resolve(root); }

  async open(signal: AbortSignal) {
    if (this.base) throw new Error('Worktree already opened');
    this.root = await realpath(this.root);
    this.directory = path.join(await realpath(path.dirname(this.dir)), path.basename(this.dir));
    const top = (await git(this.root, ['rev-parse', '--show-toplevel'], signal)).trim();
    if (canonical(await realpath(top)) !== canonical(this.root)) throw new Error('可写任务必须使用 Git 仓库根目录');
    if (lstatSync(this.dir, { throwIfNoEntry: false })) throw new Error('Worktree path already exists: ' + this.dir);
    this.base = (await git(this.root, ['rev-parse', '--verify', 'HEAD'], signal)).trim();
    signal.throwIfAborted();
    // Let git finish its atomic registration before checking cancellation.
    await git(this.root, ['worktree', 'add', '-b', this.branch, this.dir, this.base]);
    this.added = true;
    signal.throwIfAborted();
    if ((await git(this.dir, ['rev-parse', 'HEAD'], signal)).trim() !== this.base)
      throw new Error('工作树起点校验失败');
  }

  private async files(signal?: AbortSignal) {
    if (!this.added) throw new Error('Worktree is not open');
    // Intent-to-add includes new files without staging their contents.
    const intent = () => git(this.dir, ['add', '-N', '--', '.'], signal);
    try {
      await intent();
    } catch (error) {
      // Concurrent Windows checkouts can race to install the shared empty blob.
      if (process.platform !== 'win32' || !String(error).includes('cannot create an empty blob')) throw error;
      await delay(100);
      await intent();
    }
    const stats = await git(this.dir, [...diff, '--numstat', '-z', this.base, '--'], signal);
    return stats.split('\0').filter(Boolean).map(line => {
      const [added, deleted, ...name] = line.split('\t');
      return { relPath: name.join('\t'), binary: added === '-', additions: Number(added) || 0, deletions: Number(deleted) || 0 };
    });
  }

  async review(signal: AbortSignal) {
    const files = await this.files(signal);
    const patch = await git(this.dir, [...diff, this.base, '--'], signal);
    // Git's text review omits binary payloads. Provide the apply-ready version alongside it.
    const truncated = files.some(file => file.binary);
    const binaryPatch = truncated
      ? await git(this.dir, [...diff, '--binary', '--full-index', this.base, '--'], signal) : undefined;
    return { baseSha: this.base, files, patch, truncated, binaryPatch };
  }

  async mergeBack(options: WorktreeMergeOptions = {}): Promise<WorktreeMergeResult> {
    return (await TaskWorktree.mergeBatch([this], 'atomic_all', options))[0];
  }

  private async checkPatch(signal?: AbortSignal) {
    const temp = await mkdtemp(path.join(tmpdir(), 'o-patch-'));
    try {
      const patch = path.join(temp, 'changes.patch');
      await git(this.dir, [...diff, '--binary', '--full-index', '--output=' + patch, this.base, '--'], signal);
      await git(this.root, ['apply', '--check', '--whitespace=nowarn', patch], signal);
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  // Preflight the entire batch before the first write. All accepted tasks share
  // one undo log, including when skipping tasks with conflicting paths.
  static async mergeBatch(trees: TaskWorktree[], policy: MergePolicy, { signal }: WorktreeMergeOptions = {}) {
    const results: WorktreeMergeResult[] = trees.map(t => ({
      applied: false, baseSha: t.base, files: [], conflicts: [],
    }));
    if (!trees.length) return results;
    try {
      const root = await realpath(trees[0].root);
      for (const [i, tree] of trees.entries()) {
        if (canonical(await realpath(tree.root)) !== canonical(root)) throw new Error('Cannot merge different repositories');
        results[i].files = await tree.files(signal);
      }
      const plans = results.map((): Change[] => []);
      for (const [i, result] of results.entries()) {
        for (const { relPath } of result.files) {
          if (results.some(other => other !== result && other.files.some(f => overlaps(f.relPath, relPath)))) {
            result.conflicts.push({ relPath, reason: 'Overlapping subagent targets' });
            continue;
          }
          signal?.throwIfAborted();
          try {
            plans[i].push(await snapshot(root, trees[i].dir, relPath));
          } catch (error) {
            result.conflicts.push({ relPath, reason: String(error) });
          }
        }
      }
      // Check after capturing preimages: edits made during preparation show up
      // here, and later edits fail the kernel's compare-and-replace check.
      const status = await git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], signal);
      const dirty = status.split('\0').filter(Boolean).map(row => row.slice(3));
      // Status can hide assume-unchanged and skip-worktree entries.
      const tracked = await git(root, ['ls-files', '-v', '-z'], signal);
      for (const row of tracked.split('\0')) if (/^[a-zS] /.test(row)) dirty.push(row.slice(2));
      const head = (await git(root, ['rev-parse', '--verify', 'HEAD'], signal)).trim();
      const accepted: WorktreeMergeResult[] = [];
      const changes: Change[] = [];
      for (const [i, result] of results.entries()) {
        for (const { relPath } of result.files) {
          if (dirty.some(name => overlaps(name, relPath)))
            result.conflicts.push({ relPath, reason: 'Dirty or hidden parent target (uncommitted or untracked)' });
          if (head !== result.baseSha) result.conflicts.push({ relPath, reason: 'Parent HEAD changed' });
        }
        if (result.conflicts.length) continue;
        if (plans[i].length) {
          try {
            await trees[i].checkPatch(signal);
          } catch (error) {
            signal?.throwIfAborted();
            result.error = String(error);
            for (const { relPath } of result.files)
              result.conflicts.push({ relPath, reason: 'git apply --check failed' });
            continue;
          }
        }
        changes.push(...plans[i]);
        accepted.push(result);
      }
      if (policy !== 'skip_conflicting' && accepted.length !== trees.length)
        throw new Error('Atomic merge blocked by conflicts');
      await applyTransaction(changes, signal);
      for (const result of accepted) result.applied = true;
    } catch (error) {
      for (const result of results) result.error ??= String(error);
    }
    return results;
  }

  async rollback() {
    if (!this.base) return;
    const ref = 'refs/heads/' + this.branch;
    const registered = async () => (await git(this.root, ['worktree', 'list', '--porcelain'])).includes(this.key);
    const hasRef = async () => (await git(this.root, ['for-each-ref', '--format=%(refname)', ref])).trim() === ref;
    // A Windows file handle can briefly outlive the verification process.
    // Re-query on retry: removal may already have unregistered this tree.
    for (let attempt = 0; ; attempt++) {
      try {
        await detachLinks(this.dir);
        if (this.added || await registered()) {
          try {
            await git(this.root, ['worktree', 'remove', '--force', this.dir]);
          } catch (error) {
            if (await registered()) {
              if (lstatSync(this.dir, { throwIfNoEntry: false })) throw error;
              await git(this.root, ['worktree', 'prune', '--expire=now']);
            }
          }
        }
        // Git can unregister a checkout even if directory removal failed.
        if (lstatSync(this.dir, { throwIfNoEntry: false })) await rm(this.dir, { recursive: true });
        this.added = false;
        if (await hasRef()) await git(this.root, ['branch', '-D', this.branch]);
        if (await registered() || await hasRef() || lstatSync(this.dir, { throwIfNoEntry: false }))
          throw new Error('隔离目录清理未完成: ' + this.dir);
        this.base = '';
        return;
      } catch (error) {
        this.added = false;
        if (attempt >= 3) throw error;
        await delay(100 * (attempt + 1));
      }
    }
  }
}
