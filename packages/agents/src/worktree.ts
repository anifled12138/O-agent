import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=', '-c', 'core.quotePath=false', ...args], {
    cwd, windowsHide: true, signal, timeout: 60000, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

// Each task owns a fresh branch. Never reset, stage or clean the parent checkout.
export class TaskWorktree {
  readonly key = randomUUID();
  readonly dir = path.join(tmpdir(), 'o-sub-' + this.key);
  readonly branch = 'agents/' + this.key;
  private base = '';
  private added = false;

  constructor(private readonly root: string) {}

  async open(signal: AbortSignal) {
    const top = (await git(this.root, ['rev-parse', '--show-toplevel'], signal)).trim();
    if (await realpath(top) !== await realpath(this.root)) throw new Error('可写任务必须使用 Git 仓库根目录');
    this.base = (await git(this.root, ['rev-parse', '--verify', 'HEAD'], signal)).trim();
    signal.throwIfAborted();
    // Let git finish its atomic registration before checking cancellation.
    await git(this.root, ['worktree', 'add', '-b', this.branch, this.dir, this.base]);
    this.added = true;
    signal.throwIfAborted();
    if ((await git(this.dir, ['rev-parse', 'HEAD'], signal)).trim() !== this.base)
      throw new Error('工作树起点校验失败');
  }

  async review(signal: AbortSignal) {
    // Intent-to-add includes new files without staging their contents.
    await git(this.dir, ['add', '-N', '--', '.'], signal);
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const stats = await git(this.dir, [...args, '--numstat', '-z', this.base, '--'], signal);
    const files = stats.split('\0').filter(Boolean).map(line => {
      const [added, deleted, ...name] = line.split('\t');
      return { relPath: name.join('\t'), binary: added === '-', additions: Number(added) || 0, deletions: Number(deleted) || 0 };
    });
    const patch = await git(this.dir, [...args, this.base, '--'], signal);
    return { baseSha: this.base, files, patch: patch.slice(0, 64000), truncated: patch.length > 64000 };
  }

  async rollback() {
    if (!this.base) return;
    if (this.added) await git(this.root, ['worktree', 'remove', '--force', this.dir]);
    // Delete only the private ref, and only if it still points to the starting commit.
    const ref = 'refs/heads/' + this.branch;
    if ((await git(this.root, ['for-each-ref', '--format=%(refname)', ref])).trim() === ref)
      await git(this.root, ['update-ref', '-d', ref, this.base]);
    const entries = await git(this.root, ['worktree', 'list', '--porcelain']);
    if (entries.includes(this.key)) throw new Error('隔离目录清理未完成: ' + this.dir);
  }
}
