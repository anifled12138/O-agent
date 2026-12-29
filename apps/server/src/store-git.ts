import type { DatabaseSync } from 'node:sqlite';
import type { TrackedTree, TreeRegistry } from '@harness/code-intel';

const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;

export class GitStore implements TreeRegistry {
  constructor(public readonly db: DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS git_worktrees (id TEXT PRIMARY KEY, root TEXT NOT NULL, dir TEXT UNIQUE NOT NULL, data TEXT NOT NULL)');
  }

  save(tree: TrackedTree) {
    const data = JSON.stringify(tree);
    this.db.prepare('INSERT INTO git_worktrees(id,root,dir,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(tree.id,key(tree.workspaceDir),key(tree.path),data);
    if (JSON.stringify(this.find(tree.path)) !== data) throw Error('工作树记录写入失败');
  }

  find(dir: string): TrackedTree | undefined {
    const row = this.db.prepare('SELECT data FROM git_worktrees WHERE dir=?').get(key(dir));
    return row ? JSON.parse(String(row.data)) : undefined;
  }

  all(root: string): TrackedTree[] {
    return this.db.prepare('SELECT data FROM git_worktrees WHERE root=? ORDER BY rowid').all(key(root))
      .map(row=>JSON.parse(String(row.data)));
  }

  forget(id: string) {
    const result = this.db.prepare('DELETE FROM git_worktrees WHERE id=?').run(id);
    if (!result.changes) throw Error('找不到工作树记录');
  }
}
