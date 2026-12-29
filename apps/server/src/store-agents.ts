import type { DatabaseSync } from 'node:sqlite';
import { presets, validateRole, type Role, type AgentTask } from '@harness/agents';

export class AgentsStore {
  constructor(public readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_roles(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_tasks(
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS agent_task_session ON agent_tasks(session_id);
    `);
    const insert = db.prepare('INSERT OR IGNORE INTO agent_roles VALUES (?, ?)');
    for (const role of presets) insert.run(role.id, JSON.stringify(role));
  }

  listRoles(): Role[] {
    return this.db.prepare('SELECT data FROM agent_roles ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.data)));
  }

  getRole(id: string): Role | undefined {
    const row = this.db.prepare('SELECT data FROM agent_roles WHERE id=?').get(id);
    return row && JSON.parse(String(row.data));
  }

  saveRole(input: Partial<Role> & { id: string }): Role {
    const role = validateRole(input, input.id, this.getRole(input.id));
    this.db.prepare('INSERT OR REPLACE INTO agent_roles VALUES (?, ?)').run(role.id, JSON.stringify(role));
    const saved = this.getRole(role.id);
    if (!saved || JSON.stringify(saved) !== JSON.stringify(role)) throw new Error('角色保存校验失败');
    return saved;
  }

  deleteRole(id: string) {
    if (this.getRole(id)?.builtIn) throw new Error('内置角色不能删除');
    const result = this.db.prepare('DELETE FROM agent_roles WHERE id=?').run(id);
    return result.changes === 1 && !this.getRole(id);
  }

  saveTask(task: AgentTask) {
    const data = JSON.stringify(task);
    this.db.prepare(`INSERT INTO agent_tasks VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE session_id=excluded.session_id`)
      .run(task.id, task.sessionId, data);
    const row = this.db.prepare('SELECT data FROM agent_tasks WHERE id=? AND session_id=?').get(task.id, task.sessionId);
    if (row?.data !== data) throw new Error('子任务保存校验失败');
  }

  listTasks(sessionId: string): AgentTask[] {
    return this.db.prepare('SELECT data FROM agent_tasks WHERE session_id=? ORDER BY rowid DESC').all(sessionId)
      .map(row => JSON.parse(String(row.data)));
  }
}
