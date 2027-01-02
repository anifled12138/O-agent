import type { DatabaseSync } from 'node:sqlite';
import type { StoredMessage } from './store-sessions.js';

// Persist only UTF-16 offsets into the displayed strings. Never copy hidden turns,
// model inputs or tool payloads into an answer to reconstruct its ordering.
export function placeTools(db: DatabaseSync, message: StoredMessage, runId: string) {
  const cuts: NonNullable<StoredMessage['steeringCuts']> = [];
  const calls = new Map<string, { turn: string; startedAt: string }>();
  for (const row of db.prepare(`SELECT turn_id, tool_call_id, started_at FROM tool_invocations
      WHERE run_id=? AND session_id=?`).iterate(runId, message.sessionId)) {
    const id = String(row.tool_call_id);
    if (calls.has(id)) return;
    calls.set(id, { turn: String(row.turn_id), startedAt: String(row.started_at) });
  }
  // Even a replaced final answer can retain verifiable invocation timestamps.
  for (const tool of message.toolCalls) tool.startedAt ??= calls.get(tool.id)?.startedAt;
  const positions = new Map<string, { text: number; reasoning: number; segment: number }>();
  let text = 0, reasoning = 0;
  function advance(full: string, cursor: number, part: string) {
    const trimmed = part.trim();
    if (!trimmed) return cursor;
    const start = full.indexOf(trimmed, cursor);
    if (start < 0 || full.slice(cursor, start).trim()) return -1;
    return start + trimmed.length;
  }
  const turns = db.prepare(`SELECT id, role, content, reasoning FROM turns
    WHERE run_id=? AND session_id=? AND role IN ('assistant','steering') ORDER BY rowid`);
  for (const turn of turns.iterate(runId, message.sessionId)) {
    if (turn.role === 'steering') {
      cuts.push({ id: String(turn.id), text, reasoning, tools: 0 });
      continue;
    }
    text = advance(message.content, text, String(turn.content));
    reasoning = advance(message.reasoning ?? '', reasoning, String(turn.reasoning ?? ''));
    if (text < 0 || reasoning < 0) return;
    positions.set(String(turn.id), { text, reasoning, segment: cuts.length });
  }
  const located = [];
  let last = { text: 0, reasoning: 0 };
  for (const tool of message.toolCalls) {
    const call = calls.get(tool.id);
    const position = call && positions.get(call.turn);
    if (!call || !position || position.text < last.text || position.reasoning < last.reasoning) return;
    if (cuts[position.segment]) cuts[position.segment].tools = located.length + 1;
    located.push({ ...tool, position: { text: position.text, reasoning: position.reasoning } });
    last = position;
  }
  message.toolCalls = located;
  if (cuts.length) {
    for (let i = 1; i < cuts.length; i++) cuts[i].tools = Math.max(cuts[i].tools, cuts[i - 1].tools);
    // Status replies are streamed separately and deliberately excluded from model history.
    const byId = new Map(cuts.map(c => [c.id, c]));
    for (const event of db.prepare(`SELECT payload_json FROM events WHERE task_id=? AND kind='run.guidance'
        AND json_extract(payload_json,'$.runId')=? AND json_extract(payload_json,'$.reason')='status_inquiry'`)
        .iterate(message.sessionId, runId)) {
      const { steeringId, message: progress } = JSON.parse(String(event.payload_json));
      const cut = byId.get(steeringId);
      if (cut && typeof progress === 'string') cut.progress = progress;
    }
    message.steeringCuts = cuts;
  }
}
