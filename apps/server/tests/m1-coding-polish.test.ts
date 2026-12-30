import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPatch } from '@harness/code-intel';
import { MockModelClient } from '@harness/provider';
import type { ToolCallRequest } from '@harness/protocol';
import { classifyToolFailure } from '@harness/runtime';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

let dir: string;
let server: HarnessServerApp;
let session: ChatSession;

async function open() {
  server = new HarnessServerApp({
    dataDir: dir, runtimeId: 'polish', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-only',
  });
  await server.init();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'm1-polish-'));
  await open();
  server.pluginCenter.updateTerminalSettings({ sandboxMode: 'host' });
  const response = await server.app.request('/api/v2/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceDir: join(dir, 'workspace'), permissionProfile: 'full_auto' }),
  });
  session = (await response.json() as { session: ChatSession }).session;
});

afterEach(async () => {
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

const file = (name: string) => join(session.workspaceDir, name);
async function invoke(name: string, args: Record<string, unknown>, ctx = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return await lease.invoke(name, args, {
      taskId: session.id, sessionId: session.id, workspaceDir: session.workspaceDir,
      nodeId: 'polish', runtimeId: 'polish', toolCallId: 'call', ...ctx,
    });
  } finally {
    await lease.release();
  }
}

const edit = (target: string, replacement = 'new') =>
  invoke('edit_file', { path: 'edit.txt', target, replacement });

it('round-trips read_file ranges and preserves literal replacements and unrelated EOLs', async () => {
  const original = 'head\r\nfirst\r\nsecond\r\ntail\n';
  await writeFile(file('edit.txt'), original);
  const { output } = await invoke('read_file', { path: 'edit.txt', startLine: 2, endLine: 3 });
  expect(output.content).toBe('first\nsecond');
  const edited = await edit(String(output.content), '$&\n$$');
  expect(await readFile(file('edit.txt'), 'utf8')).toBe('head\r\n$&\r\n$$\r\ntail\n');
  expect(edited.compensation).toMatchObject({ previousContentBase64: Buffer.from(original).toString('base64') });
  await edit('tail', 'last\nline');
  expect(await readFile(file('edit.txt'), 'utf8')).toBe('head\r\n$&\r\n$$\r\nlast\r\nline\n');
  await edit('\nlast', '\nnext');
  expect(await readFile(file('edit.txt'), 'utf8')).toBe('head\r\n$&\r\n$$\r\nnext\r\nline\n');
  await invoke('write_file', { path: 'edit.txt', content: 'one\ntwo\n' });
  await edit('one\r\ntwo', 'x\r\ny');
  expect(await readFile(file('edit.txt'), 'utf8')).toBe('x\ny\n');
});

it('reports exact and normalized conflicts with overlapping matches and at most ten line numbers', async () => {
  const original = 'aaa\r\n' + 'start\r\nend\r\n'.repeat(11);
  await writeFile(file('edit.txt'), original);
  await expect(edit('aa')).rejects.toThrow('found 2 occurrences at lines 1, 1.');
  await expect(edit('start\nend')).rejects.toThrow(
    'Ambiguous edit in edit.txt: found 11 occurrences at lines 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, ...' +
    '. Include more surrounding context.');
  expect(classifyToolFailure('Ambiguous edit')).toBe('conflict');
  expect(classifyToolFailure('AMBIGUOUS EDIT in timeout.ts')).toBe('conflict');
  expect(await readFile(file('edit.txt'), 'utf8')).toBe(original);
});

it('shows real nearby lines for whitespace mismatches and the closest anchor without changing the file', async () => {
  const original = 'x'.repeat(500) + '\n  const  count = 42\n\treturn count\nend\n';
  await writeFile(file('edit.txt'), original);
  await expect(edit('const count = 42\nreturn count')).rejects.toThrow(
    /indentation\/whitespace mismatch near line 2:[\s\S]*  const  count = 42\n\treturn count/);
  await expect(edit('end\nconst count = 41')).rejects.toThrow(/nearest candidate line 2:\nx{1,79}\n  const  count = 42/);
  expect(await readFile(file('edit.txt'), 'utf8')).toBe(original);
});

it('identifies bad and ambiguous hunks and rolls back a failure after the first file was written', async () => {
  const root = session.workspaceDir;
  const original = 'a\nb\nc\nb\n';
  await writeFile(file('a.txt'), original);
  const header = '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+A\n@@ -3 +3 @@\n';
  await expect(applyPatch(root, header + '-missing\n+C\n')).rejects.toThrow(
    /hunk 2 \(expected start line 3\): expected: missing\nactual: b\nc\nb/);
  await expect(applyPatch(root, header + '-b\n+C\n')).rejects.toThrow(
    /不唯一.*hunk 2 .*expected start line 3.*lines 2, 4/);
  expect(await readFile(file('a.txt'), 'utf8')).toBe(original);
  const patch = header + '-c\n+C\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new\n';
  const writes: string[] = [];
  await expect(applyPatch(root, patch, { onAccess(kind, path) {
    if (kind === 'write') {
      writes.push(path);
      if (path === 'new.txt') throw new Error('second write rejected');
    }
  } })).rejects.toThrow('second write rejected');
  expect(writes).toEqual(['a.txt', 'new.txt']);
  expect(await readFile(file('a.txt'), 'utf8')).toBe(original);
  await expect(readFile(file('new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

function model(call?: ToolCallRequest) {
  return new MockModelClient((_, index) => ({
    content: index || !call ? 'done' : '', model: 'mock', latencyMs: 1,
    finishReason: index || !call ? 'stop' : 'tool_calls', toolCalls: !index && call ? [call] : [],
    usage: { promptTokens: 10, completionTokens: 10, cachedPromptTokens: 0, totalTokens: 20 },
  }));
}

function turn(modelClient: MockModelClient, signal: AbortSignal, emit: (event: StreamEvent) => void) {
  return runRealAgentTurn({
    session, userContent: 'check workspace', modelClient, signal, emit,
    kernel: server.kernel, store: server.store, bootstrap: server.bootstrap,
    approvalBroker: server.approvalBroker, hooks: server.runtimeHooks,
  });
}

it('streams bounded command chunks before the result, reports exact omissions and persists the full log', async () => {
  await writeFile(file('log.cjs'), [
    "process.stderr.write('warning\\n');",
    "setTimeout(() => process.stdout.write('start\\n' + 'abcdefghij\\n'.repeat(5000) + 'end'), 150);",
  ].join('\n'));
  const client = model({ id: 'logs', name: 'run_command', arguments: { command: 'node log.cjs' } });
  client.config.contextWindow = 4096;
  const events: StreamEvent[] = [];
  const run = server.runManager.startRun(session.id, async ({ signal, emit }) => {
    await turn(client, signal, emit);
  });
  const sub = server.runManager.subscribe(session.id, event => events.push(event));
  await sub.promise;
  const chunks = events.filter(e => e.type === 'tool_output_delta');
  expect(chunks.some(e => e.stream === 'stderr' && e.chunk.includes('warning'))).toBe(true);
  expect(chunks.some(e => e.stream === 'stdout' && e.chunk.includes('start'))).toBe(true);
  expect(chunks.every(e => e.toolCallId === 'logs' && e.toolName === 'run_command')).toBe(true);
  expect(chunks.reduce((n, e) => n + Buffer.byteLength(e.chunk), 0)).toBeGreaterThanOrEqual(50_000);
  const result = events.find(e => e.type === 'tool_result')!;
  expect(events.indexOf(chunks.at(-1)!)).toBeLessThan(events.indexOf(result));
  expect(run.events.filter(e => e.type === 'tool_output_delta')
    .reduce((n, e) => n + Buffer.byteLength(e.chunk), 0)).toBe(16384);
  expect(result.tool).toMatchObject({ status: 'done', output: { truncated: true } });
  const preview = (result.tool.output as { stdout: string }).stdout;
  const marker = /\n…\[已省略中段 (\d+) 字符 \/ 约 (\d+) 行，完整日志已保存\]…\n/.exec(preview)!;
  expect(marker).toBeTruthy();
  const artifact = events.find(e => e.type === 'artifact_created')!.artifact;
  const rawArtifact = await readFile(file(artifact.relPath), 'utf8');
  expect(rawArtifact).toContain('# Metadata');
  expect(rawArtifact).toContain('# STDOUT\n');
  const fullStdout = rawArtifact.split('# STDOUT\n')[1].split('\n# STDERR\n')[0].replaceAll('\r\n', '\n');
  expect(fullStdout).toBe('start\n' + 'abcdefghij\n'.repeat(5000) + 'end');
  const omitted = fullStdout.slice(marker.index, marker.index + Number(marker[1]));
  expect(preview.replace(marker[0], omitted).replaceAll('\r\n', '\n')).toBe(fullStdout);
  expect(events.at(-1)).toMatchObject({ type: 'done', runStatus: 'completed' });
});

it('coalesces consecutive streams for replay only and resumes inside a merged SSE frame', async () => {
  const seen: [number, string][] = [];
  const run = server.runManager.startRun(session.id, async ({ emit }) => {
    await Promise.resolve();
    const send = (id: string, chunk: string, stream: 'stdout' | 'stderr' = 'stdout') =>
      emit({ type: 'tool_output_delta', toolCallId: id, toolName: 'run_command', stream, chunk });
    send('a', 'first');
    send('a', 'second');
    send('a', 'err', 'stderr');
    send('a', '🚀'.repeat(5000));
    send('a', 'live only');
    send('b', 'other');
    emit({ type: 'text_delta', delta: 'after' });
  });
  server.runManager.subscribe(session.id, (event, id) => {
    if (event.type === 'tool_output_delta') seen.push([id, event.chunk]);
  });
  await run.promise;
  expect(seen.map(([id]) => id)).toEqual([0, 1, 2, 3, 4, 5]);
  expect(seen[4][1]).toBe('live only');
  const replay = run.events.filter(e => e.type === 'tool_output_delta');
  expect(replay.map(e => e.chunk)).toEqual(['firstsecond', 'err', '🚀'.repeat(Math.floor((16384 - 14) / 4)), 'other']);
  const response = await server.app.request(`/api/v2/sessions/${session.id}/stream?from=1`);
  const frames = await response.text();
  expect(frames).toContain('"chunk":"second"');
  expect(frames).not.toContain('first');
  expect(frames).not.toContain('live only');
  expect(frames).toContain('"delta":"after"');
  expect([...frames.matchAll(/^id: *(\d+)/gm)].map(m => Number(m[1]))).toEqual([1, 2, 3, 5, 6]);
});

it('keeps a failed artifact write visible in both the model preview and the tool result', async () => {
  await writeFile(file('.o-artifacts'), 'occupied');
  await writeFile(file('long.cjs'), "process.stdout.write('x'.repeat(30000));");
  const client = model({ id: 'long', name: 'run_command', arguments: { command: 'node long.cjs' } });
  client.config.contextWindow = 4096;
  const complete = client.complete.bind(client);
  let preview = '';
  client.complete = async req => {
    preview ||= req.messages.find(m => m.role === 'tool')?.content ?? '';
    return complete(req);
  };
  const events: StreamEvent[] = [];
  await turn(client, AbortSignal.timeout(15000), e => events.push(e));
  expect(preview).toContain('落盘失败');
  expect(preview).not.toContain('完整日志已保存');
  expect(events.some(e => e.type === 'artifact_created')).toBe(false);
  expect(events.find(e => e.type === 'tool_result')?.tool.output).toMatchObject({
    stdout: expect.stringContaining('日志未保存'),
  });
  expect(await readFile(file('.o-artifacts'), 'utf8')).toBe('occupied');
});

const sleep = process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5';

it('surfaces timeout metadata on the failed tool trace without reporting command success', async () => {
  const client = model({ id: 'slow', name: 'run_command', arguments: { command: sleep, timeoutMs: 1000 } });
  const events: StreamEvent[] = [];
  const result = await turn(client, AbortSignal.timeout(15000), e => events.push(e));
  expect(result.run?.status).not.toBe('completed');
  expect(events.find(e => e.type === 'tool_result')?.tool).toMatchObject({
    status: 'error', error: expect.stringContaining('命令超时 (1000ms) [host]'),
    output: { timedOut: true, timeoutMs: 1000 },
  });
});

it('distinguishes a deadline from nonzero exit and user cancellation', async () => {
  const timed = await invoke('run_command', { command: sleep, timeoutMs: 1000 });
  expect(timed.output).toMatchObject({ timedOut: true, timeoutMs: 1000 });
  expect(timed.summary).toContain('命令超时 (1000ms) [host]');
  expect(timed.artifactOutput).toMatch(/"timedOut":\s*true/);
  expect(timed.artifactOutput).toMatch(/"timeoutMs":\s*1000/);
  const failed = await invoke('run_command', { command: 'exit 7' });
  expect(failed.output.exitCode).toBe(7);
  expect(failed.output.timedOut).toBeUndefined();
  const controller = new AbortController();
  const pending = invoke('run_command', { command: sleep, timeoutMs: 3000 }, { signal: controller.signal });
  controller.abort(new Error('user stopped'));
  await expect(pending).rejects.toThrow('user stopped');
});

it('validates waitMs, supports immediate start and reports buffered bytes and stable elapsed time', async () => {
  const manage = async (action: string, args = {}) => (await invoke('manage_process', { action, ...args })).output;
  const schema = server.kernel.listActiveCapabilities().find(t => t.name === 'manage_process')!.inputSchema;
  expect(schema.properties?.waitMs).toMatchObject({ type: 'integer', default: 400, minimum: 0, maximum: 10000 });
  for (const waitMs of [-1, 10001, 0.5]) {
    await expect(manage('start', { waitMs, command: sleep })).rejects.toThrow(/waitMs/);
  }
  expect((await manage('list')).processes).toEqual([]);
  const active = await manage('start', { command: sleep, waitMs: 0 });
  expect(active).toMatchObject({ status: 'running', bufferedBytes: 0, elapsedMs: expect.any(Number) });
  await manage('stop', { processId: active.processId });
  const done = await manage('start', { command: 'echo ready', waitMs: 10000 });
  expect(done).toMatchObject({ status: 'exited', exitCode: 0, initialOutput: expect.stringContaining('ready') });
  const stats = { processId: done.processId, bufferedBytes: Buffer.byteLength(String(done.initialOutput)), elapsedMs: done.elapsedMs };
  expect(stats.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(await manage('output', { processId: done.processId })).toMatchObject(stats);
  expect((await manage('list')).processes).toContainEqual(expect.objectContaining(stats));
});

it.each([
  { text: 'partial answer', reasoning: '', trace: false },
  { text: '', reasoning: 'thinking', trace: false },
  { text: 'partial answer', reasoning: 'thinking', trace: true },
  { text: '', reasoning: '', trace: true },
])('persists interrupted output after restart with text="$text", reasoning="$reasoning", trace=$trace',
  async ({ text, reasoning, trace }) => {
    await writeFile(file('input.txt'), 'hello');
    const client = model({ id: 'read', name: 'read_file', arguments: { path: 'input.txt' } });
    let first = trace;
    client.streamComplete = async (request, cb) => {
      if (first) {
        first = false;
        return client.complete(request);
      }
      cb.onReasoningDelta?.(reasoning.slice(0, 2));
      cb.onReasoningDelta?.(reasoning.slice(2));
      cb.onTextDelta?.(text.slice(0, 3));
      cb.onTextDelta?.(text.slice(3));
      server.runManager.stopRun(session.id);
      request.signal!.throwIfAborted();
      throw new Error('expected Stop to abort');
    };
    const events: StreamEvent[] = [];
    const run = server.runManager.startRun(session.id, async ({ signal, emit }) => {
      await turn(client, signal, event => { events.push(event); emit(event); });
    });
    await run.promise;
    expect(events.filter(e => e.type === 'done')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', runStatus: 'cancelled' });
    const done = events.find(e => e.type === 'done')!;
    await server.shutdown();
    await open();
    const saved = server.store.listMessages(session.id).filter(m => m.role === 'assistant');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id: done.message.id, content: (text ? text + '\n\n' : '') + '_（已由用户手动停止生成）_',
      reasoning: reasoning || undefined, toolCalls: trace ? [{ id: 'read', status: 'done' }] : [],
    });
    expect(server.store.runtime.getLatestRun(session.id)).toMatchObject({
      status: 'cancelled', finalMessageId: saved[0].id,
    });
    expect(server.store.getSession(session.id)?.status).toBe('idle');
  });

it('returns the exact pending steering and follow-up queue on session reload and clears it on Stop', async () => {
  const url = '/api/v2/sessions/' + session.id;
  const detail = async () => (await server.app.request(url)).json();
  expect(await detail()).toMatchObject({ pendingSteering: [] });
  const run = server.runManager.startRun(session.id, ({ signal }) =>
    new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })));
  const items = [];
  for (const mode of ['steer', 'follow_up']) {
    const response = await server.app.request(url + '/steer', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, content: 'queued ' + mode }),
    });
    const { item } = await response.json() as { item: unknown };
    expect(item).toMatchObject({ mode, content: 'queued ' + mode });
    items.push(item);
  }
  expect(await detail()).toMatchObject({ pendingSteering: items });
  server.runManager.stopRun(session.id);
  await run.promise;
  expect(await detail()).toMatchObject({ isRunning: false, pendingSteering: [] });
});
