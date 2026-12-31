import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';

async function fixture() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-v33-async-'));
  const app = new HarnessServerApp({
    dataDir, runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-secret-12345678',
  });
  onTestFinished(async () => {
    await app.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await app.init();
  const res = await app.app.request('/api/v2/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'async' }),
  });
  const { session } = await res.json() as { session: { id: string; workspaceDir: string } };
  return { app, coordinator: app.asyncCoordinator, sessionId: session.id, workspaceDir: session.workspaceDir };
}

it('rejects unsafe subagent IDs before creating directories, saving tasks or starting work', async () => {
  const { coordinator, sessionId, workspaceDir } = await fixture();
  const emptyDir = await fs.mkdtemp(path.join(workspaceDir, 'empty-'));
  const execute = vi.fn(async () => ({ reply: 'unexpected', history: [], toolCalls: 0 }));
  coordinator.setSubagentExecutor(execute);
  for (const existingTaskId of ['../escape', 'a/../../foo', 'a/b', 'a\\b', '..', '.', '', 'a..b', 'a:b']) {
    await expect(coordinator.launchSubagent({
      sessionId, workspaceDir: emptyDir, role: 'reviewer', prompt: 'review', existingTaskId,
    })).rejects.toThrow(new RangeError('无效的子代理任务 ID'));
    expect(await fs.readdir(emptyDir)).toEqual([]);
  }
  expect(execute).not.toHaveBeenCalled();
  expect(coordinator.listTasks(sessionId)).toEqual([]);
});

it('rejects blank prompts and delivers the validated timer prompt after trimming', async () => {
  const { app, coordinator, sessionId } = await fixture();
  for (const prompt of ['', '   ']) {
    expect(() => coordinator.scheduleTimer({ sessionId, durationSeconds: 0, prompt }))
      .toThrow(new RangeError('定时唤醒提示不能为空'));
  }
  expect(coordinator.listTasks(sessionId)).toEqual([]);
  const wakeup = new Promise<string>(resolve => {
    coordinator.setWakeupDispatcher((_id, message) => resolve(message));
  });
  const params = { sessionId, durationSeconds: 0, prompt: '  check progress  ' };
  const timer = coordinator.scheduleTimer(params);
  params.prompt = '';
  expect(await wakeup).toContain('check progress');
  expect(app.store.async.getTask(timer.id)).toMatchObject({
    status: 'completed', prompt: 'check progress', resultSummary: 'check progress',
  });
  expect(app.store.async.listPendingInbox(sessionId)).toMatchObject([{ kind: 'timer_fired', sourceTaskId: timer.id }]);
});

it('rejects blank commands before resolving the terminal executor through either entry point', async () => {
  const { app, coordinator, sessionId, workspaceDir } = await fixture();
  const executor = vi.fn(() => { throw new Error('unexpected terminal access'); });
  coordinator.setExecutor(executor);
  const lease = app.kernel.acquireLease();
  try {
    for (const command of ['', '   ']) {
      await expect(coordinator.runAsyncCommand({ sessionId, workspaceDir, command }))
        .rejects.toThrow(new RangeError('执行命令不能为空'));
      await expect(lease.invoke('run_async_command', { command }, {
        sessionId, taskId: sessionId, workspaceDir, runtimeId: 'test', nodeId: 'local', toolCallId: 'command',
      })).rejects.toThrow('执行命令不能为空');
    }
    expect(executor).not.toHaveBeenCalled();
    expect(coordinator.listTasks(sessionId)).toEqual([]);
  } finally {
    await lease.release();
  }
});
