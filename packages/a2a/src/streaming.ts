import type { A2ATaskSummary } from '@harness/protocol';
import { boundary, type Artifact, type Part, type TaskEvent } from './types.js';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Preserve the exact final message, including formatting, when it is also a JSON object.
export function responseArtifacts(task: A2ATaskSummary): Artifact[] {
  if (task.state !== 'completed' || !task.outputSummary) return [];
  const text = task.outputSummary;
  const parts: Part[] = [{ kind: 'text', text }];
  let data: unknown;
  if (text.trimStart().startsWith('{')) {
    try { data = JSON.parse(text); }
    catch { data = undefined; } // Ordinary text beginning with a brace.
  }
  parts.push({ kind: 'data', data: record(data) ? data : { taskId: task.id, state: task.state, timestamp: task.updatedAt } });
  return [{ artifactId: task.id + '-text', name: 'response', parts }];
}

export function wireTask(task: A2ATaskSummary) {
  const message = task.error || (task.state === 'input-required' ? task.outputSummary : undefined);
  return {
    kind: 'task', id: task.id, contextId: task.sessionId ?? task.id,
    status: { state: task.state, timestamp: task.updatedAt,
      message: message ? { kind: 'message', role: 'agent', messageId: task.id + '-' + task.updatedAt,
        parts: [{ kind: 'text' as const, text: message }] } : undefined },
    artifacts: responseArtifacts(task),
  };
}

// Chunk only verified output. Model deltas may still be drafts, tool calls or failed attempts.
export function* taskEvents(task: A2ATaskSummary): Generator<TaskEvent> {
  const { id: taskId, contextId, status, artifacts } = wireTask(task);
  for (const artifact of artifacts) {
    if (!artifact.parts.length) continue;
    const [first, ...rest] = artifact.parts;
    const text = first.kind === 'text' ? first.text : '';
    if (!text.length) {
      yield { kind: 'artifact-update', taskId, contextId, artifact: { ...artifact, parts: [...artifact.parts] },
        append: false, lastChunk: true };
      continue;
    }
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8192, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end++;
      const lastChunk = end === text.length;
      const parts: Part[] = [{ kind: 'text', text: text.slice(start, end) }];
      if (lastChunk) parts.push(...rest);
      yield { kind: 'artifact-update', taskId, contextId, artifact: { ...artifact, parts }, append: start > 0, lastChunk };
      start = end;
    }
  }
  yield { kind: 'status-update', taskId, contextId, status, final: boundary(task.state) };
}

export function partSummary(parts: Part[] = []): string {
  if (!Array.isArray(parts) || parts.some(p => !p || !(p.kind === 'text' && typeof p.text === 'string'
      || p.kind === 'data' && record(p.data)))) throw new Error('Invalid A2A parts');
  return parts.map(p => p.kind === 'text' ? p.text : '').join('') ||
    parts.map(p => p.kind === 'data' ? JSON.stringify(p.data) : '').join('\n');
}

export class ArtifactBuffer {
  private readonly items = new Map<string, Artifact>();

  put(artifact: Artifact, append = false) {
    if (typeof artifact?.artifactId !== 'string' || !artifact.artifactId || !Array.isArray(artifact.parts))
      throw new Error('Invalid A2A artifact');
    partSummary(artifact.parts);
    const { artifactId, name, parts } = artifact;
    const previous = append ? this.items.get(artifactId) : undefined;
    this.items.set(artifactId, { artifactId, name: name ?? previous?.name,
      parts: previous ? [...previous.parts, ...parts] : [...parts] });
  }

  snapshot() {
    return Array.from(this.items.values(), artifact => ({ ...artifact, parts: [...artifact.parts] }));
  }
}

export class FrameError extends Error {}

// Treat CR as a line ending immediately, even when LF arrives in a later chunk.
export async function* parseSse<T>(chunks: AsyncIterable<string>, signal?: AbortSignal): AsyncGenerator<T> {
  signal?.throwIfAborted();
  let atStart = true;
  let line = '';
  let afterCR = false;
  let data: string[] = [];
  const field = (value: string) => {
    if (value === 'data') data.push('');
    else if (value.startsWith('data:')) data.push(value.substring(value[5] === ' ' ? 6 : 5));
    // Comments and other SSE fields carry no JSON payload.
  };
  for await (const chunk of chunks) {
    signal?.throwIfAborted();
    if (!chunk.length) continue;
    let start = atStart && chunk.startsWith('\uFEFF') ? 1 : 0;
    atStart = false;
    for (let i = start; i < chunk.length; i++) {
      const char = chunk[i];
      const skip = afterCR && char === '\n';
      afterCR = char === '\r';
      if (skip) { start = i + 1; continue; }
      if (!afterCR && char !== '\n') continue;
      line += chunk.substring(start, i);
      start = i + 1;
      if (line) field(line);
      else if (data.length) {
        signal?.throwIfAborted();
        let value: T;
        try { value = JSON.parse(data.join('\n')); }
        catch { throw new FrameError('Invalid SSE response'); }
        data = [];
        yield value;
        signal?.throwIfAborted();
      }
      line = '';
    }
    line += chunk.substring(start);
  }
  field(line);
  if (data.length) throw new FrameError('Incomplete SSE response');
}
