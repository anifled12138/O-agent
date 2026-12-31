import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { inspectHistory } from '../../../benchmarks/dogfood.js';

it('isolates sessions, excludes denial, and only projects aggregate incident evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oagent-history-'));
  const file = join(dir, 'test.db');
  try {
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        CREATE TABLE runs(id,session_id,created_at,status,user_prompt,stop_reason);
        CREATE TABLE tool_invocations(run_id,status,tool_name,error,failure_class);
        INSERT INTO runs VALUES
          (1,'a',1,'failed','private prompt','Provider HTTP 400: private detail'),
          (2,'b',2,'failed','private prompt','Provider HTTP 400'),
          (3,'a',3,'completed','private prompt',NULL),
          (4,'b',4,'completed','different prompt',NULL);
        INSERT INTO tool_invocations VALUES
          (3,'error','update_plan','Invalid inputSchema: required property ''title''','execution_error'),
          (3,'error','private tool','private log','private class'),
          (4,'denied','run_command','private denial','permission_denied');
      `);
    } finally {
      db.close();
    }
    const report = inspectHistory(file);
    expect(report.runs).toMatchObject({ completed: 2, completedWithToolErrors: 1, repeatedAfter400: 1 });
    expect(report.friction).toHaveLength(2);
    expect(report.probes).toHaveLength(2);
    expect(JSON.stringify(report)).not.toContain('private');
    expect(inspectHistory(file)).toEqual(report);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
