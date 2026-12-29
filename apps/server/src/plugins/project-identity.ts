import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '@harness/protocol';

export function computeWorkspaceHash(dir: string): string {
  const absolute = path.resolve(dir);
  return sha256Hex(process.platform === 'win32' ? absolute.toLowerCase() : absolute).slice(0, 16);
}

export interface ProjectIdentity {
  projectId: string;
  workspaceId: string;
}

function findWorktree(root: string) {
  let parent = root;
  while (!statSync(path.join(parent, '.git'), { throwIfNoEntry: false })) {
    if (parent === path.dirname(parent)) return undefined;
    parent = path.dirname(parent);
  }
  return parent;
}

function git(dir: string, ...args: string[]) {
  return execFileSync('git', args, { cwd: dir, windowsHide: true, timeout: 2500,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
}

// Snapshot HEAD separately from the cached identity. A checkout does not change the worktree ID.
export function distillationSource(dir: string): ProjectIdentity & {
  scope: 'project' | 'workspace'; sourceCommit?: string;
} {
  const identity = resolveProjectIdentity(dir);
  try {
    if (!findWorktree(realpathSync.native(dir))) return { ...identity, scope: 'project' };
    const sourceCommit = git(dir, 'rev-parse', '--verify', 'HEAD');
    const merged = identity.projectId === identity.workspaceId && git(dir, 'for-each-ref',
      '--contains=' + sourceCommit, '--format=%(refname)', 'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master');
    return { ...identity, sourceCommit, scope: merged ? 'project' : 'workspace' };
  } catch {
    // Unknown ancestry must not publish branch-local evidence to the project.
    return { ...identity, scope: 'workspace' };
  }
}

const cache = new Map<string, { identity: ProjectIdentity; marker: string; stamp: number }>();

export function resolveProjectIdentity(dir: string): ProjectIdentity {
  let root = path.resolve(dir);
  try {
    root = realpathSync.native(root);
    const parent = findWorktree(root);
    if (!parent) {
      const workspaceId = computeWorkspaceHash(root);
      return { projectId: workspaceId, workspaceId };
    }
    const cached = cache.get(root);
    if (cached && path.dirname(cached.marker) === parent &&
        statSync(cached.marker, { throwIfNoEntry: false })?.mtimeMs === cached.stamp) {
      return cached.identity;
    }
    const [common, top] = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel')
      .split(/\r?\n/);
    const gitDir = realpathSync.native(common);
    const tree = realpathSync.native(top);
    // Preserve legacy project hashes for ordinary repositories.
    const project = path.basename(gitDir) === '.git' ? path.dirname(gitDir) : gitDir;
    const identity = { projectId: computeWorkspaceHash(project), workspaceId: computeWorkspaceHash(tree) };
    const marker = path.join(tree, '.git');
    const stamp = statSync(marker, { throwIfNoEntry: false })?.mtimeMs;
    if (stamp !== undefined) {
      if (cache.size >= 256) cache.clear();
      cache.set(root, { identity, marker, stamp });
    }
    return identity;
  } catch {
    // Missing Git, inaccessible remote workspace or an ordinary directory.
    const workspaceId = computeWorkspaceHash(root);
    return { projectId: workspaceId, workspaceId };
  }
}
