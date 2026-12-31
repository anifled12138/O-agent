import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Project only fixed labels and counts. Raw prompts, tool inputs and error text stay in SQLite.
export function inspectHistory(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('BEGIN');
    const runs = db.prepare(`
      WITH history AS (
        SELECT status, user_prompt, stop_reason,
          EXISTS (SELECT 1 FROM tool_invocations t WHERE t.run_id=r.id AND t.status='error') AS had_error,
          NOT EXISTS (SELECT 1 FROM tool_invocations t WHERE t.run_id=r.id) AS no_calls,
          lead(user_prompt) OVER (PARTITION BY session_id ORDER BY created_at, rowid) AS next_prompt
        FROM runs r
      )
      SELECT count(*) AS runs,
        count(*) FILTER (WHERE status='completed') AS completed,
        count(*) FILTER (WHERE status='completed' AND had_error) AS completedWithToolErrors,
        count(*) FILTER (WHERE user_prompt LIKE '请基于已有执行轨迹、工作区现状和检查点%') AS resumePrompts,
        count(*) FILTER (WHERE status='failed' AND no_calls AND length(trim(user_prompt))>0
          AND next_prompt=user_prompt AND stop_reason LIKE 'Provider HTTP 400%') AS repeatedAfter400
      FROM history
    `).get();
    const friction = db.prepare(`
      WITH faults AS (
        SELECT t.run_id, r.session_id, r.status='completed' AS completed,
          CASE WHEN t.tool_name IN ('run_command','read_file','write_file','edit_file','update_plan',
                'manage_client_extension','create_ui_plugin_bundle','grep_search','web_fetch')
            THEN t.tool_name ELSE 'other' END AS tool,
          CASE
            WHEN t.error LIKE 'Invalid inputSchema:%' AND t.error LIKE '%required property ''title''%' THEN 'missing_title'
            WHEN t.error LIKE 'Invalid inputSchema:%' AND t.error LIKE '%required property ''status''%' THEN 'missing_status'
            WHEN t.failure_class IN ('conflict','not_found','execution_error') THEN t.failure_class
            ELSE 'other' END AS symptom
        FROM tool_invocations t JOIN runs r ON r.id=t.run_id WHERE t.status='error'
      )
      SELECT tool,symptom,count(*) AS errors,count(DISTINCT run_id) AS runs,
        count(DISTINCT session_id) AS sessions,count(*) FILTER (WHERE completed) AS inCompleted
      FROM faults GROUP BY tool,symptom ORDER BY runs DESC,errors DESC,tool,symptom
    `).all();
    const probes = [];
    if (runs?.repeatedAfter400) probes.push('inspect-pre-tool-400-before-any-retry');
    if (friction.some(f => f.tool === 'update_plan' && f.symptom === 'missing_title'))
      probes.push('update-existing-step-by-id-without-losing-title-or-dependencies');
    return { runs, friction, probes };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Usage: tsx benchmarks/dogfood.ts <harness.db>');
  console.log(JSON.stringify(inspectHistory(process.argv[2]), null, 2));
}
