import dns from 'node:dns/promises';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createTerminalPlugin, createWorkspaceFsPlugin, Microkernel } from '@harness/kernel';
import { MockModelClient, type CompletionResponse } from '@harness/provider';
import { BudgetTracker, normalizeRunBudget, runAgentRuntime, spillToolOutputIfNeeded } from '@harness/runtime';
import { registerPromptContributor, runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { cronContext, evaluateToolApproval } from '../src/approval.js';
import { allowedTarget, BrowserSessions } from '../src/plugins/browser.js';
import { formatProjectContextForPrompt, loadWorkspaceProjectContext } from '../src/workspace-context.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'unshackle-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function reply(toolCalls: CompletionResponse['toolCalls'] = []): CompletionResponse {
  return {
    content: toolCalls.length ? '' : 'done', toolCalls, model: 'mock', latencyMs: 1,
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage: { promptTokens: 20, completionTokens: 5, cachedPromptTokens: 0, totalTokens: 25 },
  };
}

it('scales the rule quota from 8K to 1M and points to the original UTF-8 file on overflow', async () => {
  const dir = await workspace();
  const load = (contextWindow: number) => loadWorkspaceProjectContext(dir, undefined, { contextWindow });
  const rules = '项目规则\n'.repeat(6000) + 'END';
  await writeFile(join(dir, 'AGENTS.md'), rules);
  const small = await load(8192);
  expect(small).toMatchObject({ rulesTruncated: true, rulesPath: 'AGENTS.md', rulesBytes: Buffer.byteLength(rules) });
  expect(small.rulesContent!.length).toBeLessThan(rules.length);
  expect(formatProjectContextForPrompt(small)).toMatch(/文件指针.*AGENTS\.md.*read_file/);
  expect(await load(1_000_000)).toMatchObject({
    rulesTruncated: false, rulesPath: 'AGENTS.md', rulesBytes: Buffer.byteLength(rules), rulesContent: rules,
  });

  const huge = rules.repeat(10);
  await writeFile(join(dir, 'AGENTS.md'), huge);
  const large = await load(1_000_000);
  expect(large).toMatchObject({ rulesTruncated: true, rulesPath: 'AGENTS.md', rulesBytes: Buffer.byteLength(huge) });
  expect(large.rulesContent!.length).toBeGreaterThan(small.rulesContent!.length);
  expect(formatProjectContextForPrompt(large)).toContain('read_file');
  expect(await readFile(join(dir, large.rulesPath!), 'utf8')).toBe(huge);
});

it('delivers both ends of failed run_command streams to the model and saves the omitted middle', async () => {
  const workspaceDir = await workspace();
  await writeFile(join(workspaceDir, 'logs.cjs'), [
    "const body = 'x'.repeat(30000) + 'MIDDLE' + 'y'.repeat(30000);",
    "process.stdout.write('OUT_HEAD' + body + 'OUT_TAIL');",
    "process.stderr.write('ERR_HEAD' + body + 'FATAL_TAIL');",
    'process.exitCode = 1;',
  ].join('\n'));
  const kernel = new Microkernel('test');
  onTestFinished(async () => { await kernel.shutdown(); });
  await kernel.mountPlugin(createTerminalPlugin(() => ({
    sandboxMode: 'host', networkIsolated: false, failClosed: false,
  })));
  let preview = '';
  const modelClient = new MockModelClient((req, index) => {
    if (!index) return reply([{ id: 'logs', name: 'run_command', arguments: { command: 'node logs.cjs' } }]);
    preview ||= req.messages.find(m => m.role === 'tool')?.content ?? '';
    return reply();
  });
  modelClient.config.contextWindow = 4096;
  const result = await runAgentRuntime({
    kernel, modelClient, workspaceDir, sessionId: 's', systemPrompt: 'test', userPrompt: 'check logs',
  });
  expect(result.invocations[0]).toMatchObject({ status: 'error', evidence: { outcome: 'confirmed_failure' } });
  expect(preview).toContain('"truncated":true');
  for (const marker of ['OUT_HEAD', 'OUT_TAIL', 'ERR_HEAD', 'FATAL_TAIL']) expect(preview).toContain(marker);
  expect(preview).not.toContain('MIDDLE');
  const artifact = result.artifacts[0];
  expect(preview).toContain(artifact.relPath);
  const fullText = await readFile(join(workspaceDir, artifact.relPath), 'utf8');
  expect(fullText).toContain('# STDOUT\n');
  expect(fullText).toContain('# STDERR\n');
  const stdoutPart = fullText.split('# STDOUT\n')[1].split('\n# STDERR\n')[0];
  const stderrPart = fullText.split('\n# STDERR\n')[1];
  expect(stdoutPart).toContain('MIDDLE');
  expect(stderrPart).toContain('MIDDLE');
});

it('reports a failed artifact write without advertising a saved file', async () => {
  const workspaceDir = await workspace();
  await writeFile(join(workspaceDir, '.o-artifacts'), 'occupied');
  const result = await spillToolOutputIfNeeded({
    workspaceDir, runId: 'run', sessionId: 's', toolName: 'run_command', toolCallId: 'logs',
    rawOutput: 'preview', artifactOutput: 'full',
  });
  expect(result.artifact).toBeUndefined();
  expect(result.inlineContent).toContain('落盘失败');
  expect(await readFile(join(workspaceDir, '.o-artifacts'), 'utf8')).toBe('occupied');
});

it('lists deep files, distinguishes omissions and resumes both line and character limits losslessly', async () => {
  const workspaceDir = await workspace();
  const folder = 'a/b/c/d/e/f';
  const path = folder + '/deep.txt';
  const lines = Array.from({ length: 800 }, (_, i) => String(i + 1)).join('\n');
  const last = 'x'.repeat(63_999) + '🚀end';
  await mkdir(join(workspaceDir, folder), { recursive: true });
  await writeFile(join(workspaceDir, path), lines + '\n' + last);
  const kernel = new Microkernel('test');
  onTestFinished(async () => { await kernel.shutdown(); });
  await kernel.mountPlugin(createWorkspaceFsPlugin());
  const lease = kernel.acquireLease();
  onTestFinished(() => lease.release());
  const invoke = async (name: string, args: Record<string, unknown>) => (await lease.invoke(name, args, {
    taskId: 't', nodeId: 'n', runtimeId: 'test', workspaceDir, toolCallId: name,
  })).output;
  expect(await invoke('list_files', {})).toMatchObject({ count: 3, truncated: true });
  expect(await invoke('list_files', { depth: 8, maxItems: 4 })).toMatchObject({ count: 4, truncated: true });
  const listing = await invoke('list_files', { depth: 8, maxItems: 7 });
  expect(listing).toMatchObject({ count: 7, truncated: false });
  expect(listing.items).toContainEqual(expect.objectContaining({ path, type: 'file' }));
  const first = await invoke('read_file', { path });
  expect(first).toMatchObject({ content: lines, truncated: true, nextStartLine: 801 });
  const second = await invoke('read_file', { path, startLine: first.nextStartLine });
  expect(second).toMatchObject({ truncated: true, nextStartLine: 801, nextStartColumn: 64_000 });
  const tail = await invoke('read_file', { path, startLine: second.nextStartLine, startColumn: second.nextStartColumn });
  expect(tail).toMatchObject({ truncated: false, content: '🚀end' });
  expect(tail.nextStartLine).toBeUndefined();
  expect(String(second.content) + tail.content).toBe(last);
});

it('allows public desktop sites by default and enforces exact configured origins and the control port', () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', undefined);
  vi.stubEnv('HARNESS_PORT', undefined);
  expect(() => allowedTarget('http://127.0.0.1:8787', false)).toThrow(/控制端口/);
  vi.stubEnv('HARNESS_PORT', '9876');
  const publicSite = 'https://example.org';
  for (const url of [publicSite, 'http://example.org', 'http://localhost:5173']) {
    expect(allowedTarget(url, false).origin).toBe(url);
    expect(() => allowedTarget(url, true)).toThrow(/未授权/);
  }
  for (const url of ['http://10.1.2.3', 'http://[fd00::1]', 'http://169.254.169.254', 'http://intranet.local',
    'file:///secret', 'https://user@example.org']) {
    for (const cloud of [false, true]) expect(() => allowedTarget(url, cloud)).toThrow();
  }
  const control = ['localhost', 'localhost.', '127.0.0.1', '127.0.0.2', '[::1]', '[::ffff:7f00:1]']
    .map(host => 'http://' + host + ':9876');
  for (const url of control) expect(() => allowedTarget(url, false)).toThrow(/控制端口/);
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', [publicSite + '/', ...control].join(','));
  for (const cloud of [false, true]) {
    expect(allowedTarget(publicSite + '/test', cloud).pathname).toBe('/test');
    for (const url of [publicSite + '.invalid', publicSite + ':8443', 'http://localhost:5173', 'http://10.1.2.3'])
      expect(() => allowedTarget(url, cloud)).toThrow(/未授权/);
    for (const url of control) expect(() => allowedTarget(url, cloud)).toThrow(/控制端口/);
  }
});

it('rejects a desktop extra origin resolving to a private address before browser launch', async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', '');
  const resolver: { lookup(host: string, options: { all: true }): Promise<{ address: string }[]> } = dns;
  vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '127.0.0.1' }]);
  const browser = new BrowserSessions(false);
  onTestFinished(() => browser.dispose());
  await expect(browser.run('s', {
    action: 'open', url: 'http://localhost:5173', origins: ['https://alias.example.org'],
  })).rejects.toThrow(/私有地址/);
  expect(await browser.run('s', { action: 'status' })).toMatchObject({ open: false });
});

it('allows cross-dir reads in all interactive modes, writes/commands in full_auto, asks in workspace_auto, and denies in cron', () => {
  const workspaceDir = join(tmpdir(), 'project');
  const checkWs = (p: string) => evaluateToolApproval('workspace_auto', 'run_command',
    { command: 'cat "' + p + '"' }, undefined, { workspaceDir });
  const checkFull = (p: string) => evaluateToolApproval('full_auto', 'run_command',
    { command: 'cat "' + p + '"' }, undefined, { workspaceDir });
  const outside = join(tmpdir(), 'project-other', 'notes.txt');
  expect(evaluateToolApproval('workspace_auto', 'read_file', { path: outside }, 'BUILTIN', { workspaceDir, effect: 'read_only' }).decision).toBe('allow');
  expect(evaluateToolApproval('ask_every_time', 'read_file', { path: outside }, 'BUILTIN', { workspaceDir, effect: 'read_only' }).decision).toBe('allow');
  expect(checkFull(join(workspaceDir, 'notes.txt')).decision).toBe('allow');
  expect(checkFull(outside).decision).toBe('allow');
  expect(checkFull('../notes.txt').decision).toBe('allow');
  expect(checkWs(outside)).toMatchObject({ decision: 'ask', requiresApproval: true, reason: expect.stringContaining('执行命令') });
  for (const tool of ['read_file', 'glob_files', 'grep_search', 'list_files']) {
    expect(evaluateToolApproval('workspace_auto', tool, {path: '../notes.txt'}).decision).toBe('allow');
    expect(evaluateToolApproval('workspace_auto', tool, {path: outside}, undefined, {workspaceDir}).decision).toBe('allow');
    expect(evaluateToolApproval('workspace_auto', tool, {path: outside}, undefined,
      {workspaceDir, source: 'cron'}).decision).toBe('deny');
  }
  expect(checkWs('../notes.txt').decision).toBe('ask');
  expect(cronContext.run(true, () => checkFull(outside)).decision).toBe('deny');
  expect(cronContext.run(true, () => checkWs(outside)).decision).toBe('deny');
});

it('keeps interactive limits opt-in and distinguishes failed calls from repeated steps', () => {
  expect(normalizeRunBudget(undefined, true)).toEqual({});
  const explicit = {maxSteps: 7, maxModelRequests: 8, maxWallClockMs: 9000};
  expect(normalizeRunBudget(explicit, true)).toMatchObject(explicit);
  const failures = new BudgetTracker({maxConsecutiveFailures: 20}, undefined, true);
  const repeated = new BudgetTracker({maxNoProgressSteps: 10}, undefined, true);
  for (let i = 0; i < 20; i++) {
    expect(failures.checkBeforeStep().exhausted).toBe(false);
    failures.recordStep({allToolsFailed: true, madeProgress: true});
  }
  for (let i = 0; i < 10; i++) {
    expect(repeated.checkBeforeStep().exhausted).toBe(false);
    repeated.recordStep({allToolsFailed: false, madeProgress: false});
  }
  expect(failures.checkBeforeStep()).toMatchObject({
    exhausted: true, reason: 'max_consecutive_failures', message: expect.stringMatching(/连续 20 步.*调用均失败/),
  });
  expect(repeated.checkBeforeStep()).toMatchObject({
    exhausted: true, reason: 'max_no_progress', message: expect.stringMatching(/连续 10 步完全重复.*无进展/),
  });
});

it('injects a dynamic contributor into real turns only while its scope is active', async () => {
  const app = new HarnessServerApp({ dataDir: await workspace(), runtimeId: 'test', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test' });
  onTestFinished(() => app.shutdown());
  await app.init({ readOnly: true });
  const response = await app.app.request('/api/v2/sessions', { method: 'POST' });
  const { session } = await response.json() as { session: { id: string } };
  const scope = app.kernel.rootScope.fork('extension');
  const marker = 'dynamic-block-42';
  const contributor = vi.fn(() => marker);
  registerPromptContributor(app.kernel, scope, 'custom', contributor);
  expect(() => registerPromptContributor(app.kernel, scope, 'custom', () => 'duplicate')).toThrow(/Duplicate/);
  const prompts: string[] = [];
  const modelClient = new MockModelClient(req => {
    expect(req.messages[0].content).not.toContain(marker);
    prompts.push(req.messages.at(-1)!.content);
    return reply();
  });
  const turn = () => runRealAgentTurn({
    session: app.store.getSession(session.id)!, modelClient, userContent: 'check', kernel: app.kernel,
    store: app.store, bootstrap: app.bootstrap, approvalBroker: app.approvalBroker,
    signal: AbortSignal.timeout(10000), emit: () => {},
  });
  await turn();
  expect(prompts[0]).toContain(marker);
  expect((await scope.dispose()).errors).toEqual([]);
  expect(app.kernel.getService<Map<string, unknown>>('prompt.contributors')?.has('custom')).toBe(false);
  await turn();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).not.toContain(marker);
  expect(contributor).toHaveBeenCalledTimes(1);
});
