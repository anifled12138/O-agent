import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@harness/protocol';
import { MockModelClient, type CompletionRequest, type ModelClient } from '@harness/provider';
import { compactInTurnMessages } from '../src/context-manager.js';

const pairs = 150;
const outputBytes = 50 * 1024; // Production stress fixture, 50 KiB per observation.
const config = new MockModelClient(() => { throw Error('unexpected completion'); }).config;
let workspaceDir: string;
beforeEach(async () => { workspaceDir = await mkdtemp(join(tmpdir(), 'v5-fork-')); });
afterEach(async () => { await rm(workspaceDir, { recursive: true, force: true }); });

function transcript(stream: boolean) {
  const messages: ChatMessage[] = [{ role: 'system', content: 'stable' }];
  for (let i = 0; i < pairs; i++) {
    const id = 'call-' + i;
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', arguments: { path: id } }] },
      { role: 'tool', toolCallId: id, toolName: 'read_file', content: id.padEnd(outputBytes, 'x') });
  }
  // In the streaming case the retained user consumes a window by itself. Only the closed fork fits.
  messages.push({ role: 'user', content: stream ? 'y'.repeat(config.contextWindow) : 'continue' });
  return messages;
}

const estimateInput = (messages: ChatMessage[]) => messages.reduce((n, m) => n + m.content.length, 0);

it('produces a durable summary when transient masking alone would have been sufficient', async () => {
  const result = await compactInTurnMessages({ force: true, localOnly: true, requireSummary: true,
    keepRecentCount: 0, estimateInput, contextWindow: config.contextWindow, modelClient: { config, complete: vi.fn() },
    messages: [{ role: 'user', content: 'check' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call', name: 'read_file', arguments: { path: 'a' } }] },
      { role: 'tool', toolCallId: 'call', content: 'long output'.repeat(4000) }] });
  expect(result).toMatchObject({ compacted: true, method: 'local', summary: expect.stringContaining('read_file') });
  expect(result.afterTokens).toBeLessThan(result.beforeTokens);
});

async function maskObservation(name: string, args: Record<string, unknown>, content: string,
  options: { remote?: boolean; history?: ChatMessage[] } = {}) {
  const id = 'call-' + (options.history?.length ?? 0);
  const assistant: ChatMessage = { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: args }] };
  const messages: ChatMessage[] = [...(options.history ?? []), assistant,
    { role: 'tool', toolCallId: id, content }, { role: 'user', content: 'continue' }];
  const paths: string[] = [];
  const result = await compactInTurnMessages({ messages, force: true, estimateInput,
    workspaceDir: options.remote ? undefined : workspaceDir, contextWindow: config.contextWindow,
    modelClient: { config, complete: vi.fn() }, onArtifact: a => paths.push(a.relPath) });
  expect(result).toMatchObject({ method: 'mask', maskedCount: 1 });
  expect(result.messages.at(-3)).toBe(assistant);
  const stub = result.messages.at(-2)!.content;
  expect(stub).toMatch(/^\[观测已折叠，/);
  expect(stub).not.toMatch(/[\r\n\u00b7]/);
  expect(stub.length).toBeLessThan(content.length);
  if (options.remote) expect(paths).toEqual([]);
  else {
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^\.o-artifacts\/obs_[\w.-]+\.txt$/);
    expect(stub).toContain('read_file ' + paths[0]);
    expect(await readFile(join(workspaceDir, paths[0]), 'utf8')).toBe(content);
  }
  return { stub, messages: result.messages };
}

it('keeps the first buried failure and file range while removing over 95% of a 50 KiB log', async () => {
  const log = ('x'.repeat(outputBytes / 2) + '\r\nFAIL TypeError: missing item\r\nERROR later\n').padEnd(outputBytes, 'y');
  const { stub } = await maskObservation('read_file', { path: 'logs/build.log', startLine: 5, endLine: 90 }, log);
  expect(stub).toContain('read_file(logs/build.log:5-90)');
  expect(stub).toContain('线索: FAIL TypeError: missing item');
  expect(stub).not.toContain('later');
  expect(stub.length).toBeLessThan(log.length * 0.05);
});

it('decodes command diagnostics and retains the nonzero exit and first command line', async () => {
  const { stub } = await maskObservation('run_command', { command: 'npm test\r\necho next' },
    JSON.stringify({ exitCode: 1, stdout: 'x'.repeat(outputBytes), stderr: 'start\nAssertionError: mismatch\nend' }));
  expect(stub).toContain('run_command(npm test)');
  expect(stub).toContain('exit=1');
  expect(stub).toContain('AssertionError: mismatch');
  expect(stub).not.toContain('next');
});

it('keeps clean results compact and leaves a previous mask untouched on the next pass', async () => {
  const clean = JSON.stringify({ exitCode: 0, error: null, stdout: 'ok'.repeat(outputBytes) });
  const first = await maskObservation('inspect', { private: 'irrelevant' }, clean);
  expect(first.stub).toMatch(/^\[观测已折叠，inspect -> read_file \.o-artifacts\/obs_[\w.-]+\.txt\]$/);
  const second = await maskObservation('glob_files', { pattern: '*.ts' }, clean, { history: first.messages });
  expect(second.stub).toContain('glob_files(*.ts)');
  expect(second.messages[1]).toBe(first.messages[1]);
});

it('keeps the query and re-call hint for a remote read without a workspace', async () => {
  const { stub } = await maskObservation('grep_search', { pattern: 'timeout', path: 'logs/' },
    'match\n'.repeat(outputBytes), { remote: true });
  expect(stub).toBe('[观测已折叠，按原参数重新调用 grep_search(timeout, logs/)，调用 ID call-0]');
});

it('keeps structured failure details even without a conventional error marker', async () => {
  const { stub } = await maskObservation('edit_file', { path: 'src/main.ts' },
    JSON.stringify({ status: 'failed', error: { message: 'wrong context\nextra' }, content: 'x'.repeat(outputBytes) }));
  expect(stub).toContain('edit_file(src/main.ts)');
  expect(stub).toContain('status=failed | 线索: wrong context]');
});

it('omits a diagnostic that would make the mask larger than the original', async () => {
  const { stub } = await maskObservation('run_command', { command: 'build' }, 'ERROR ' + 'x'.repeat(outputBytes));
  expect(stub).not.toContain('线索');
});

it('matches out-of-order results, reuses a prior spill and leaves short and already folded results intact', async () => {
  const pointer = '.o-artifacts/log_original.txt';
  const prior = '[观测已折叠，read_file(old.log) -> read_file .o-artifacts/obs_old.txt | 线索: FAIL old]';
  const history: ChatMessage[] = [
    { role: 'assistant', content: '', toolCalls: [
      { id: 'short', name: 'write_file', arguments: { path: 'short.txt' } },
      { id: 'long', name: 'run_command', arguments: { command: 'build' } },
      { id: 'old', name: 'read_file', arguments: { path: 'old.log' } },
    ] },
    { role: 'tool', toolCallId: 'old', content: prior },
    { role: 'tool', toolCallId: 'long', content: '[完整输出 ' + pointer + '，用 read_file 或 grep_search 检索]\n' +
      'exitCode: 2\n' + 'x'.repeat(outputBytes) + '\nENOENT missing file' },
    { role: 'tool', toolCallId: 'short', content: 'done' },
    { role: 'user', content: 'continue' },
  ];
  const onArtifact = vi.fn();
  const result = await compactInTurnMessages({ messages: history, force: true, estimateInput,
    workspaceDir, contextWindow: config.contextWindow, modelClient: { config, complete: vi.fn() }, onArtifact });
  expect(result).toMatchObject({ method: 'mask', maskedCount: 1 });
  expect(result.messages[1]).toBe(history[1]);
  expect(result.messages[2].content).toBe('[观测已折叠，run_command(build) -> read_file ' + pointer +
    ' | exit=2 | 线索: ENOENT missing file]');
  expect(result.messages[3]).toBe(history[3]);
  expect(onArtifact).not.toHaveBeenCalled();
});

async function verifyPairs(view: ChatMessage[], original: ChatMessage[], paths: string[]) {
  expect(new Set(paths).size).toBe(pairs);
  expect(view).toHaveLength(original.length);
  expect(view[0]).toEqual(original[0]);
  for (const [i, path] of paths.entries()) {
    const index = 1 + i * 2;
    expect(view[index]).toEqual(original[index]);
    expect(path).toMatch(/^\.o-artifacts\/[\w.-]+\.txt$/);
    expect(view[index + 1]).toEqual({ ...original[index + 1], content: expect.stringContaining(path) });
    expect(view[index + 1].content.length).toBeLessThan(outputBytes);
    expect(await readFile(join(workspaceDir, path), 'utf8')).toBe(original[index + 1].content);
  }
}

it('commits the dry-run mask without a model request and preserves every paired result', async () => {
  const messages = transcript(false);
  const original = structuredClone(messages);
  const paths: string[] = [];
  const complete = vi.fn();
  const result = await compactInTurnMessages({ messages, workspaceDir, estimateInput,
    contextWindow: config.contextWindow, modelClient: { config, complete, streamComplete: complete },
    onArtifact: a => paths.push(a.relPath) });
  expect(result).toMatchObject({ compacted: true, method: 'mask', maskedCount: pairs });
  expect(result.afterTokens).toBeLessThan(result.beforeTokens);
  expect(complete).not.toHaveBeenCalled();
  await verifyPairs(result.messages, original, paths);
  expect(result.messages.at(-1)).toEqual(original.at(-1));
  expect(messages).toEqual(original);
});

it.each(['summary', 'abort', '429', '502'])('streams a pre-masked fork and preserves history on %s', async outcome => {
  const messages = transcript(true);
  const original = structuredClone(messages);
  const controller = new AbortController();
  const paths: string[] = [];
  const progress = vi.fn();
  const summary = '<summary>keep the result</summary>';
  const preamble = '<analysis>private</analysis>';
  const requests: CompletionRequest[] = [];
  const modelClient: ModelClient = {
    config, complete: vi.fn(),
    async streamComplete(request, callbacks) {
      requests.push(request);
      callbacks.onTextDelta?.(preamble);
      if (outcome === 'abort') {
        controller.abort();
        request.signal?.throwIfAborted();
      }
      if (outcome !== 'summary') throw Error('HTTP ' + outcome);
      callbacks.onTextDelta?.(summary);
      return { content: preamble + summary, finishReason: 'stop', toolCalls: [], model: config.model,
        latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
    },
  };
  const pending = compactInTurnMessages({ messages, modelClient, workspaceDir, signal: controller.signal,
    estimateInput, contextWindow: config.contextWindow, onSummaryProgress: progress,
    onArtifact: a => paths.push(a.relPath) });
  if (outcome === 'abort') {
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(paths).toHaveLength(pairs);
  } else {
    const result = await pending;
    expect(result.compacted).toBe(true);
    expect(result.messages.at(-1)).toEqual(original.at(-1));
    expect(result.messages[1].content).not.toContain('private');
    if (outcome === 'summary') {
      expect(result).toMatchObject({ method: 'model', summary });
      expect(progress).toHaveBeenLastCalledWith((preamble + summary).length);
    } else {
      expect(result).toMatchObject({ method: 'fallback', error: 'HTTP ' + outcome });
      const history = paths.pop()!;
      expect(history).toMatch(/^\.o-artifacts\/history[\w.-]+\.json$/);
      expect(result.messages[1].content).toContain(history);
      // System and retained user stay live, the entire intervening prefix must be recoverable.
      expect(JSON.parse(await readFile(join(workspaceDir, history), 'utf8'))).toEqual(original.slice(1, -1));
    }
  }
  expect(messages).toEqual(original);
  expect(requests).toHaveLength(1);
  expect(requests[0].purpose).toBe('compaction');
  expect(progress).toHaveBeenCalledWith(preamble.length);
  expect(modelClient.complete).not.toHaveBeenCalled();
  await verifyPairs(requests[0].messages, original, paths);
});
