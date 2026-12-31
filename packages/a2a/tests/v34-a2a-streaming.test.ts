import { expect, it } from 'vitest';
import { ArtifactBuffer, FrameError, parseSse, partSummary, taskEvents, type Artifact } from '@harness/a2a';

async function* chunks(...values: string[]) {
  yield* values;
}

async function frames(...values: string[]) {
  const result = [];
  for await (const frame of parseSse(chunks(...values))) result.push(frame);
  return result;
}

it('strips just one BOM at the first non-empty chunk', async () => {
  expect(await frames('', '\uFEFFdata: {"ok":1}\n\n', '\uFEFFdata: 2\n\n')).toEqual([{ ok: 1 }]);
  expect(await frames('\uFEFF', '\uFEFFdata: 1\n\ndata: 2\n\n')).toEqual([2]);
});

it('treats split CRLF as one line ending within and between events', async () => {
  expect(await frames('data: {\r', '\ndata: "ok":1}\r', '\n\r', '\ndata: 2\r', '\n\r', '\n'))
    .toEqual([{ ok: 1 }, 2]);
});

it('rejects an already aborted signal before reading the source', async () => {
  const controller = new AbortController();
  controller.abort();
  let read = false;
  async function* source() {
    read = true;
    yield 'data: 1\n\n';
  }
  await expect(parseSse(source(), controller.signal).next()).rejects.toBe(controller.signal.reason);
  expect(read).toBe(false);
});

it('stops on abort during an unfinished event without requesting another chunk', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  async function* source() {
    yield 'data: {';
    controller.abort(reason);
    yield '"ok":1}';
    throw new Error('read past abort');
  }
  await expect(parseSse(source(), controller.signal).next()).rejects.toBe(reason);
});

it.each([
  ['data: broken\n\n', 'Invalid SSE response'],
  ['data: {}', 'Incomplete SSE response'],
  ['data: {}\n', 'Incomplete SSE response'],
])('preserves the FrameError contract for %j', async (input, message) => {
  const pending = parseSse(chunks(input)).next();
  await expect(pending).rejects.toBeInstanceOf(FrameError);
  await expect(pending).rejects.toHaveProperty('message', message);
});

it('isolates buffered parts from input and snapshot mutations across appends', () => {
  const buffer = new ArtifactBuffer();
  const artifact: Artifact = { artifactId: 'a', name: 'response', parts: [{ kind: 'text', text: 'first' }] };
  buffer.put(artifact);
  artifact.parts.length = 0;
  const [snapshot] = buffer.snapshot();
  snapshot.name = 'changed';
  snapshot.parts.push({ kind: 'text', text: 'unexpected' });
  const tail: Artifact = { artifactId: 'a', parts: [{ kind: 'text', text: ' second' }] };
  buffer.put(tail, true);
  tail.parts.length = 0;
  const [result] = buffer.snapshot();
  expect(result.name).toBe('response');
  expect(partSummary(result.parts)).toBe('first second');
});

it('keeps a surrogate pair intact across the existing 8192-unit boundary and reassembles all chunks', () => {
  const first = 'x'.repeat(8191) + '\u{1F30D}';
  const middle = 'y'.repeat(8192);
  const outputSummary = first + middle + 'end';
  const events = [...taskEvents({ id: 'task', state: 'completed', prompt: 'test', direction: 'inbound',
    createdAt: '2026-01-01', updatedAt: '2026-01-02', outputSummary })];
  expect(events).toMatchObject([
    { append: false, lastChunk: false, artifact: { parts: [{ text: first }] } },
    { append: true, lastChunk: false, artifact: { parts: [{ text: middle }] } },
    { append: true, lastChunk: true, artifact: { parts: [{ text: 'end' }, { kind: 'data' }] } },
    { kind: 'status-update', final: true },
  ]);
  const buffer = new ArtifactBuffer();
  for (const event of events) {
    if (event.kind === 'artifact-update') buffer.put(event.artifact, event.append);
  }
  expect(partSummary(buffer.snapshot()[0].parts)).toBe(outputSummary);
});
