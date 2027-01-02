import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDefaultHighWaterMark } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { buildBwrapArgs, createTerminalExecutor, detectBwrapAvailable, killProcessTree, terminalIsolation } from '@harness/kernel';
import { HarnessServerApp } from '../src/app.js';
import { HarnessStore } from '../src/store.js';
import { runVerificationGate } from '@harness/runtime';
import { notificationBatch, taskNotification } from '../src/task-notification.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-command-'));
  const app = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-secret-12345678' });
  await app.init();
  const lease = app.kernel.acquireLease();
  cleanup.push(async () => {
    await lease.release();
    await app.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const res = await app.app.request('/api/v2/sessions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'test' }) });
  const { session } = await res.json() as { session: { id: string; workspaceDir: string } };
  const { id, workspaceDir } = session;
  const invoke = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    (await lease.invoke(name, args, { sessionId: id, taskId: id, runtimeId: 'test',
      workspaceDir, nodeId: 'local', toolCallId: 'command', signal })).output;
  return { app, id, workspaceDir, invoke, coordinator: app.asyncCoordinator, db: app.store.async };
}

it('uses temporary foreground capture only for a workspace file blocking the log directory', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'command-log-'));
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
  const workspaceDir = await fs.mkdtemp(path.join(dir, 'workspace-'));
  const artifacts = path.join(workspaceDir, '.o-artifacts');
  await fs.writeFile(artifacts, 'occupied');
  const execute = createTerminalExecutor(() => ({ sandboxMode: 'host', networkIsolated: false, failClosed: false }));
  const params = { id: 'proc_test', sessionId: 'test', workspaceDir, stdin: false,
    command: 'node -e "process.stdout.write(\'captured\')"', logRelPath: '.o-artifacts/proc_test.txt' };
  const foreground = () => execute({ ...params, previewChars: 'captured'.length });

  // Force the POSIX failure on Windows too, leaving parent resolution untouched.
  const target = path.join(await fs.realpath(workspaceDir), params.logRelPath);
  const realpath = fs.realpath;
  const blocked = Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
  const spy = vi.spyOn(fs, 'realpath').mockImplementation(async (file, options) => {
    if (file === target) throw blocked;
    return realpath(file, options);
  });
  await expect(execute(params)).rejects.toBe(blocked);
  const cmd = await foreground();
  expect(await cmd.handle.completion).toMatchObject({ exitCode: 0 });
  expect(cmd.preview.stdout).toBe('captured');
  expect(await cmd.foreground()).toEqual({ stdout: 'captured', stderr: '' });
  await expect(fs.stat(path.dirname(cmd.temporaryLog!))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(artifacts, 'utf8')).toBe('occupied');

  await fs.unlink(artifacts);
  const outside = await fs.mkdtemp(path.join(dir, 'outside-'));
  await fs.symlink(outside, artifacts, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(foreground()).rejects.toThrow(/符号链接越界/);
  spy.mockRestore();
  await expect(foreground()).rejects.toThrow(/符号链接越界/);
  expect(await fs.readdir(outside)).toEqual([]);
});

// A working bwrap sandbox need not mount the runner's Node installation under /opt.
const forever = process.platform === 'win32'
  ? 'node -e "setInterval(() => {}, 1000)"'
  : 'while :; do sleep 1; done';
const awaitInput = process.platform === 'win32'
  ? 'node -e "process.stdin.once(\'data\', () => process.exit(0))"'
  : 'read -r line';

it.runIf(process.platform === 'linux')('probes namespaces before auto fallback and preserves fail-closed isolation', async () => {
  const { workspaceDir, invoke, app } = await fixture();
  const bin = await fs.mkdtemp(path.join(workspaceDir, 'toolchain-'));
  const probe = path.join(bin, 'probe');
  await fs.writeFile(path.join(bin, 'bwrap'), `#!/bin/sh
if [ "$1" = --version ]; then exit 0; fi
printf '%s\\n' "$*" > "$0.log"
echo 'bwrap: setting up uid map: Permission denied' >&2
exit 1
`, { mode: 0o700 });
  await fs.writeFile(probe, '#!/bin/sh\nprintf "toolchain found"\n', { mode: 0o700 });
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
  const cfg = { sandboxMode: 'auto' as const, networkIsolated: false, failClosed: false };
  try {
    vi.stubEnv('HARNESS_BWRAP_EMPTY_PROC', '0');
    expect(detectBwrapAvailable(true)).toBe(false);
    const args = () => fs.readFile(path.join(bin, 'bwrap.log'), 'utf8');
    expect(await args()).toContain('--proc /proc');
    vi.stubEnv('HARNESS_BWRAP_EMPTY_PROC', '1');
    expect(terminalIsolation(cfg).backend).toBe('host');
    expect(await args()).toContain('--dir /proc');
    expect(await args()).toContain('--unshare-pid');
    expect(await args()).toContain('-- /bin/true');
    app.pluginCenter.updateTerminalSettings(cfg);
    expect(await invoke('run_command', { command: 'probe' }))
      .toMatchObject({ exitCode: 0, stdout: 'toolchain found', sandboxBackend: 'host' });
    for (const strict of [{ failClosed: true }, { networkIsolated: true }, { sandboxMode: 'bwrap' as const }]) {
      app.pluginCenter.updateTerminalSettings({ ...cfg, ...strict });
      await expect(invoke('run_command', { command: 'probe' })).rejects.toThrow(/SANDBOX_UNAVAILABLE/);
    }
  } finally {
    vi.unstubAllEnvs();
    detectBwrapAvailable(true);
  }
});

it.runIf(process.platform !== 'win32')('closes inherited pipes even after the POSIX group leader exits', async () => {
  // If the test worker exits unexpectedly, the orphan must also stop.
  const script = `trap '' TERM; (while kill -0 ${process.pid}; do sleep 1; done) & exit 0`;
  const child = spawn('/bin/sh', ['-c', script], { detached: true });
  const closed = once(child, 'close');
  await once(child, 'exit');
  expect(child.stdout.readableEnded).toBe(false);
  await killProcessTree(child);
  await closed;
  expect(child.stdout.readableEnded).toBe(true);
});

it.runIf(process.platform === 'win32')('stores signed killed exits and reads legacy DWORD rows', async () => {
  const { app, invoke, db, coordinator } = await fixture();
  // taskkill can return 1 on some hosts. Replay the affected DWORD only after the real child closes.
  const adopt = coordinator.adoptCommand.bind(coordinator);
  vi.spyOn(coordinator, 'adoptCommand').mockImplementationOnce((handle, options) => adopt({
    ...handle, get settled() { return handle.settled; },
    completion: handle.completion.then(result => ({ ...result, exitCode: 0xffffffff })),
  }, options));
  const { taskId } = await invoke('run_command', { command: forever, runInBackground: true });
  await invoke('manage_task', { action: 'kill', taskId });
  const sql = app.store.getRawDb();
  expect(sql.prepare('SELECT exit_code FROM async_tasks WHERE id=?').get(String(taskId))).toMatchObject({ exit_code: -1 });
  sql.prepare('UPDATE async_tasks SET exit_code=? WHERE id=?').run(0xffffffff, String(taskId));
  const task = db.getTask(String(taskId))!;
  expect(task).toMatchObject({ status: 'killed', exitCode: -1 });
  const message = taskNotification({ ...task, exitCode: 0xffffffff }, 'task_failed', '');
  expect(JSON.parse(message.split('\n')[1])).toMatchObject({ status: 'killed', exit_code: -1 });
  expect(await invoke('manage_process', { action: 'read', processId: taskId })).toMatchObject({ exitCode: -1 });
});

it.runIf(process.platform === 'win32')('writes readable Windows terminal and verification logs', async () => {
  const { workspaceDir, id, invoke } = await fixture();
  const command = "Write-Output '中文输出'; $bytes = [byte[]](213,210,178,187,181,189,194,183,190,182); " +
    '[Console]::OpenStandardError().Write($bytes,0,$bytes.Length); exit -1';
  const result = await invoke('run_command', { command });
  expect(result).toMatchObject({ exitCode: -1, stdout: expect.stringContaining('中文输出'), stderr: '找不到路径' });
  let log = '';
  const report = await runVerificationGate({ runId: id, sessionId: id, attempt: 1, workspaceDir,
    hasMutations: false, mutatedPaths: [], specs: [{ kind: 'command', id, name: 'encoding', command }],
    onArtifact: artifact => { log = artifact.relPath; } });
  expect(report.checks[0].summary).toContain('exit=-1');
  const text = await fs.readFile(path.join(workspaceDir, log), 'utf8');
  expect(text).toContain('中文输出');
  expect(text).toContain('找不到路径');
});

it('adopts concurrent promotions, exposes both IDs and verifies tree exit through either tool', async () => {
  const { app, id, coordinator, invoke, db } = await fixture();
  const events: string[] = [];
  let done!: () => void;
  const run = app.runManager.startRun(id, async () => new Promise<void>(resolve => { done = resolve; }));
  const subscription = app.runManager.subscribe(id, ev => events.push(ev.type));
  try {
    const commands = await Promise.all([
      invoke('run_command', { command: forever, waitMs: 1 }),
      invoke('run_command', { command: forever, waitMs: 1 }),
      invoke('manage_process', { action: 'start', command: forever, waitMs: 0 }),
      invoke('run_async_command', { command: forever, waitMsBeforeAsync: 0 }),
    ]);
    const ids = commands.map(c => String(c.taskId));
    for (const [i, command] of commands.entries()) {
      expect(command.processId).toBe(command.taskId);
      expect(command.taskId).toMatch(i === 3 ? /^atask_/ : /^proc_/);
      expect(await invoke('manage_process', { action: 'read', processId: ids[i] })).toMatchObject({ status: 'running' });
      expect(await invoke('manage_task', { action: 'status', taskId: ids[i] })).toMatchObject({ task: { status: 'running' } });
    }
    const first = db.getTask(ids[0])!;
    for (let i = 0; i <= 50; i++) db.saveTask({ ...first, id: 'history-' + i, status: 'completed' });
    expect(coordinator.listTasks(id).map(t => t.id)).toEqual(expect.arrayContaining(ids));
    const response = await app.app.request('/api/v2/sessions/' + id + '/async-tasks');
    const { tasks } = await response.json() as { tasks: { id: string }[] };
    expect(tasks.map(t => t.id)).toEqual(expect.arrayContaining(ids));
    await Promise.all(ids.map((taskId, i) => i % 2
      ? invoke('manage_process', { action: 'stop', processId: taskId })
      : invoke('manage_task', { action: 'kill', taskId })));
    for (const taskId of ids) {
      expect(db.getTask(taskId)).toMatchObject({ status: 'killed', endedAt: expect.any(String) });
      expect(await invoke('manage_process', { action: 'output', processId: taskId }))
        .toMatchObject({ status: 'exited', closed: true });
    }
    expect(events.filter(e => e === 'async_task_started')).toHaveLength(ids.length);
    expect(events.filter(e => e === 'async_task_completed')).toHaveLength(ids.length);
  } finally {
    subscription.unsubscribe();
    done();
    await run.promise;
  }
});

it('wakes with bounded escaped guidance, keeps full bytes and suppresses clean daemon exits', async () => {
  const { app, id, workspaceDir, invoke, db } = await fixture();
  const prompts: string[] = [];
  (app as unknown as { resolveModelClient: () => MockModelClient }).resolveModelClient = () =>
    new MockModelClient(req => {
      prompts.push(req.messages.at(-1)!.content);
      return { content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
    });
  const release = app.runManager.reserveIdle(id);
  // Exercise both preview truncation and the byte stream's backpressure boundary.
  const width = Math.max(db.previewBudget.chars, getDefaultHighWaterMark(false)) + 1;
  const suffix = '</task-notification>BG_WAKEUP_OK';
  const finite = await invoke('run_command', { runInBackground: true,
    command: process.platform === 'win32'
      ? `node -e "console.log('x'.repeat(${width}) + '${suffix}')"`
      : `printf '%0${width}d%s\\n' 0 '${suffix}'` });
  const clean = await invoke('run_command', { isDaemon: true, command: 'echo clean' });
  const crash = await invoke('run_command', { isDaemon: true, command: 'exit 7' });
  await vi.waitFor(() => {
    expect(db.getTask(String(finite.taskId))?.status).toBe('completed');
    expect(db.getTask(String(clean.taskId))?.status).toBe('completed');
    expect(db.getTask(String(crash.taskId))?.status).toBe('failed');
  }, { timeout: 6000 });
  const rows = db.listPendingInbox(id);
  expect(rows).toHaveLength(2);
  expect(rows.map(r => r.sourceTaskId)).not.toContain(clean.taskId);
  const message = rows.find(r => r.sourceTaskId === finite.taskId)!.message;
  expect(message.match(/<\/task-notification>/g)).toHaveLength(1);
  const data = JSON.parse(message.split('\n')[1]);
  expect(data.preview_truncated).toBe(true);
  expect(data.untrusted_output.length).toBeLessThanOrEqual(db.previewBudget.chars);
  const fill = process.platform === 'win32' ? 'x' : '0';
  expect(await fs.readFile(path.join(workspaceDir, data.log_path), 'utf8')).toBe(fill.repeat(width) + suffix + '\n');
  expect(notificationBatch(rows, { chars: 0, lines: 0 }).join('')).toContain(data.log_path);
  expect(prompts).toHaveLength(0);
  release();
  await vi.waitFor(() => {
    expect(prompts).toHaveLength(1);
    expect(app.runManager.isRunning(id)).toBe(false);
  }, { timeout: 6000 });
  expect(prompts[0]).toContain('BG_WAKEUP_OK');
  expect(db.listPendingInbox(id)).toEqual([]);
  expect(app.store.listMessages(id).some(m => m.role === 'user')).toBe(false);
  expect(app.store.runtime.listTurnsBySession(id, -1)).toContainEqual(expect.objectContaining({
    role: 'guidance', content: expect.stringContaining('<task-notification>'),
  }));
  expect(JSON.stringify(app.store.runtime.getLatestRun(id)?.taskState?.constraints)).not.toContain('BG_WAKEUP_OK');
});

it('shares terminal fail-closed policy and binds the workspace separately from cwd', async () => {
  const { app, invoke } = await fixture();
  app.pluginCenter.updateTerminalSettings({ sandboxMode: 'host', failClosed: true });
  for (const tool of ['run_command', 'run_async_command'])
    await expect(invoke(tool, { command: 'echo forbidden' })).rejects.toThrow(/SANDBOX_UNAVAILABLE/);
  const args = buildBwrapArgs('pwd', '/ws', true, '/ws/sub');
  expect(args.join(' ')).toContain('--bind /ws /ws --chdir /ws/sub');
  expect(args.slice(-2)).toEqual(['-c', 'pwd']);
});

it('keeps a conditional timer through watchdog delivery and cancels it on completion', async () => {
  const { id, invoke, db, coordinator } = await fixture();
  coordinator.setWakeupDispatcher(() => {});
  const command = await invoke('run_async_command', {
    command: awaitInput, waitMsBeforeAsync: 0, notificationTimeoutSec: 0.01,
  });
  const timer = coordinator.scheduleTimer({ sessionId: id, durationSeconds: 3601,
    prompt: 'still running?', cancelOn: String(command.taskId) });
  await vi.waitFor(() => expect(db.listPendingInbox(id)[0]?.kind).toBe('task_timeout_notice'));
  expect(db.getTask(timer.id)?.status).toBe('running');
  await coordinator.sendInput(id, String(command.taskId), 'finish\n');
  await vi.waitFor(() => expect(db.getTask(timer.id)?.status).toBe('killed'), { timeout: 6000 });
  expect(db.listPendingInbox(id).map(row => row.kind)).toEqual(['task_timeout_notice', 'task_completed']);
});

it('rolls back failed notification insertion and accepts a terminal transition only once', async () => {
  const { db, id } = await fixture();
  const now = new Date().toISOString();
  const task = { id: 'proc_atomic', sessionId: id, kind: 'command' as const, title: 'atomic',
    ownerRuntimeId: 'test', ownerPid: process.pid, isDaemon: false, createdAt: now, updatedAt: now };
  db.saveTask({ ...task, status: 'running' });
  const finish = () => db.finalizeTaskAndEnqueueNotification({ ...task, status: 'completed', endedAt: now },
    { kind: 'task_completed', message: 'test' });
  const insert = vi.spyOn(db, 'enqueueInbox').mockImplementationOnce(() => { throw Error('write failed'); });
  expect(finish).toThrow('write failed');
  expect(db.getTask(task.id)?.status).toBe('running');
  expect(db.listPendingInbox(id)).toEqual([]);
  insert.mockRestore();
  expect(finish()).toBe(true);
  expect(finish()).toBe(false);
  expect(db.listPendingInbox(id)).toHaveLength(1);
});

it('terminates a rejected adoption and never falls back to a local registry', async () => {
  const { invoke, coordinator, db, id } = await fixture();
  const adopt = vi.spyOn(coordinator, 'adoptCommand').mockRejectedValueOnce(new Error('insert unavailable'));
  await expect(invoke('run_command', { command: forever, runInBackground: true })).rejects.toThrow('insert unavailable');
  const handle = adopt.mock.calls[0][0];
  expect(handle.settled?.endedAt).toBeTruthy();
  expect(db.getTask(handle.id)).toBeUndefined();
  expect(await invoke('manage_process', { action: 'list' })).toEqual({ processes: [] });
  expect(coordinator.listTasks(id)).toEqual([]);
});

it('detaches foreground cancellation after adoption and suspends idle delivery across stop', async () => {
  const { app, invoke, coordinator, db, id } = await fixture();
  const controller = new AbortController();
  const wakeup = vi.fn();
  coordinator.setWakeupDispatcher(wakeup);
  const result = await invoke('run_command', { runInBackground: true,
    command: awaitInput }, controller.signal);
  controller.abort();
  await app.app.request('/api/v2/sessions/' + id + '/stop', { method: 'POST' });
  await coordinator.sendInput(id, String(result.taskId), 'finish\n');
  await vi.waitFor(() => expect(db.getTask(String(result.taskId))?.status).toBe('completed'), { timeout: 6000 });
  expect(app.runManager.canDispatch(id)).toBe(false);
  expect(db.listPendingInbox(id)).toHaveLength(1);
  expect(wakeup).not.toHaveBeenCalled();
  await app.runManager.startRun(id, async () => {}).promise;
  await vi.waitFor(() => expect(wakeup).toHaveBeenCalledOnce());
});

it('settles foreground cancellation without adopting the aborted command', async () => {
  const { invoke, db, id, workspaceDir } = await fixture();
  const controller = new AbortController();
  const result = invoke('run_async_command', { command: forever, waitMsBeforeAsync: 60000 }, controller.signal);
  const rejection = expect(result).rejects.toThrow('foreground stopped');
  await vi.waitFor(async () => expect(await fs.readdir(path.join(workspaceDir, '.o-artifacts')))
    .toContainEqual(expect.stringMatching(/^task_atask_/)));
  controller.abort(new Error('foreground stopped'));
  await rejection;
  expect(db.listTasksBySession(id)).toEqual([]);
});

it('keeps the first title but never restores stale session settings after a concurrent PATCH', async () => {
  const { app, id } = await fixture();
  const session = app.store.getSession(id)!;
  session.title = '新对话';
  app.store.saveSession(session);
  session.title = 'first message';
  app.store.saveRunSession(session, true);
  expect(app.store.getSession(id)?.title).toBe('first message');
  const response = await app.app.request('/api/v2/sessions/' + id, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '01/02 插件生成的新标题', permissionProfile: 'ask_every_time',
      model: 'new-model', providerId: 'new-provider', compressAt: 75 }),
  });
  expect(response.ok).toBe(true);
  for (const status of ['running', 'idle'] as const) {
    session.status = status;
    session.title = 'stale';
    app.store.saveRunSession(session);
    expect(session.title).toBe('01/02 插件生成的新标题');
    expect(app.store.getSession(id)).toMatchObject({ status, title: session.title, permissionProfile: 'ask_every_time',
      model: 'new-model', providerId: 'new-provider', compressAt: 75 });
  }
  // Even a delayed first-title initialization cannot overwrite a concurrent rename.
  session.title = 'stale first title';
  app.store.saveRunSession(session, true);
  const file = app.store.getRawDb().prepare('PRAGMA database_list').get()!.file;
  const reopened = new HarnessStore(String(file));
  try {
    expect(reopened.getSession(id)).toMatchObject({ title: '01/02 插件生成的新标题',
      permissionProfile: 'ask_every_time', model: 'new-model', providerId: 'new-provider', compressAt: 75 });
  } finally { reopened.close(); }
  app.store.deleteSession(id);
  expect(() => app.store.saveRunSession(session)).toThrow('会话不存在');
  expect(app.store.getSession(id)).toBeUndefined();
});

it('ends successful background checks after the first wake and keeps failures and explicit continuations', async () => {
  const { app, id, invoke, db } = await fixture();
  const prompts: string[] = [];
  (app as unknown as { resolveModelClient: () => MockModelClient }).resolveModelClient = () =>
    new MockModelClient(req => {
      prompts.push(req.messages.at(-1)!.content);
      return { content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } };
    });
  const waitTurns = (n: number) => vi.waitFor(() => {
    expect(prompts).toHaveLength(n);
    expect(app.runManager.isRunning(id)).toBe(false);
    expect(db.wakeDepth(id)).toBe(n);
  }, { timeout: 8000 });
  const command = async (name: string, command: string, wakeOnCompletion?: boolean) => {
    const result = await invoke(name, { command, runInBackground: true, waitMsBeforeAsync: 0,
      ...(wakeOnCompletion === undefined ? {} : { wakeOnCompletion }) });
    const taskId = String(result.taskId);
    await vi.waitFor(() => expect(db.getTask(taskId)?.status).toBe(command.startsWith('exit') ? 'failed' : 'completed'),
      { timeout: 8000 });
    return db.getTask(taskId)!;
  };
  expect((await command('run_command', 'echo title')).wakePolicy).toBe('wake');
  await waitTurns(1);
  const check = await command('run_command', 'echo verified');
  expect(check.wakePolicy).toBe('failure');
  expect(check.resultSummary).toContain('verified');
  expect((await command('run_async_command', 'exit 2', false)).wakePolicy).toBe('notify');
  expect(db.listPendingInbox(id)).toEqual([]);
  expect(prompts).toHaveLength(1);
  await command('run_command', 'exit 4');
  await waitTurns(2);
  await command('run_command', 'echo requested', true);
  await waitTurns(3);
  await command('run_command', 'echo continue', true);
  await waitTurns(4);
  await command('run_async_command', 'exit 5');
  await waitTurns(5);
  expect(db.listPendingInbox(id)).toEqual([]);
  app.runManager.steer(id, 'new user request', 'follow_up');
  app.runManager.resumePending(id);
  await vi.waitFor(() => {
    expect(db.wakeDepth(id)).toBe(0);
    expect(app.runManager.isRunning(id)).toBe(false);
    expect(db.listPendingInbox(id)).toHaveLength(0);
  }, {timeout: 6000});
  expect(app.store.listMessages(id).filter(m => m.role === 'user').map(m => m.content)).toEqual(['new user request']);
  expect((await command('run_async_command', 'echo new request')).wakePolicy).toBe('wake');
  await vi.waitFor(() => {
    expect(db.wakeDepth(id)).toBe(1);
    expect(app.runManager.isRunning(id)).toBe(false);
    expect(db.listPendingInbox(id)).toEqual([]);
  }, {timeout: 6000});
});
