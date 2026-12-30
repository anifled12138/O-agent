import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, promises as fs, type WriteStream } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type ChatMessage,
  type JsonSchema,
} from '@harness/protocol';
import { buildSanitizedEnv, safeResolveReal, type KernelPlugin } from '@harness/kernel';
import { finished } from 'node:stream/promises';
import type { HarnessStore } from '../store.js';
import type { ActiveRunManager } from '../run-manager.js';
import type { AsyncTaskRecord, InboxEventKind } from '../store-async.js';

export type SubagentExecutor = (params: {
  sessionId: string;
  taskId: string;
  role: string;
  prompt: string;
  history: ChatMessage[];
  signal: AbortSignal;
}) => Promise<{ reply: string; history: ChatMessage[]; toolCalls: number }>;

interface LiveTaskHandle {
  record: AsyncTaskRecord;
  child?: ChildProcess;
  logStream?: WriteStream;
  logAbsPath?: string;
  tailBuffer: string;
  abortController?: AbortController;
  timerHandle?: ReturnType<typeof setTimeout>;
  watchdogHandle?: ReturnType<typeof setTimeout>;
  cancelOn?: string;
}

// OS pipe/socket-sized live tail preview window in RAM (64 KiB, matching POSIX PIPE_BUF/socket buffer scale).
// Complete stdout/stderr is always streamed 100% losslessly to logRelPath on disk.
const MAX_TAIL_CHARS = 65_536;
const COALESCE_MS = 250;

function appendTail(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_TAIL_CHARS ? next.slice(-MAX_TAIL_CHARS) : next;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      if (result.error || result.status !== 0) throw result.error ?? new Error('taskkill exit ' + result.status);
    } else {
      // detached establishes a POSIX process group, including shell descendants.
      process.kill(-pid, 'SIGKILL');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    console.error('Task group termination failed', pid, error);
    child.kill();
  }
}

/**
 * Antigravity-style Reactive Async Task Coordinator (`core:async-tasks`).
 * - Supports auto-backgrounding shell commands (`waitMsBeforeAsync`), daemon processes (`isDaemon`),
 *   parallel async subagents (`launchSubagent` + `messageSubagent`), and conditional one-shot timers (`scheduleTimer`).
 * - Eliminates LLM polling loops: completed/failed tasks or watchdog timers post to a durable
 *   `session_inbox`, coalesce concurrent completions within 250ms, and automatically either steer
 *   an active run or wake up an idle/waiting_async session.
 */
export class AsyncTaskCoordinator {
  private readonly liveHandles = new Map<string, LiveTaskHandle>();
  private readonly coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;
  private wakeupDispatcher?: (sessionId: string, notificationPrompt: string, ids: string[]) => void | Promise<void>;
  private subagentExecutor?: SubagentExecutor;
  private onTaskEvent?: (sessionId: string, event: { type: string; task: AsyncTaskRecord; message?: string }) => void;

  constructor(
    private readonly runtimeId: string,
    private readonly store: HarnessStore,
    private readonly runManager: ActiveRunManager,
  ) {}

  setWakeupDispatcher(fn: (sessionId: string, notificationPrompt: string, ids: string[]) => void | Promise<void>): void {
    this.wakeupDispatcher = fn;
  }

  setSubagentExecutor(fn: SubagentExecutor): void {
    this.subagentExecutor = fn;
  }

  setTaskEventListener(
    fn: (sessionId: string, event: { type: string; task: AsyncTaskRecord; message?: string }) => void,
  ): void {
    this.onTaskEvent = fn;
  }

  cancelPendingWakeups(sessionId: string): void {
    const timer = this.coalesceTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.coalesceTimers.delete(sessionId);
    }
  }

  hasPendingFiniteTasks(sessionId: string): boolean {
    return this.store.async
      .listRunningTasks(sessionId)
      .some((t) => !t.isDaemon);
  }

  listTasks(sessionId: string): AsyncTaskRecord[] {
    return this.store.async.listTasksBySession(sessionId, 50);
  }

  async getTaskStatus(
    sessionId: string,
    taskId: string,
    tailChars = 4000,
  ): Promise<{ task: AsyncTaskRecord; outputTail: string }> {
    const task = this.store.async.getTask(taskId);
    if (!task || task.sessionId !== sessionId) {
      throw new Error(`异步任务 ${taskId} 不存在`);
    }
    const handle = this.liveHandles.get(taskId);
    if (handle && handle.tailBuffer.length > 0) {
      return { task, outputTail: handle.tailBuffer.slice(-tailChars) };
    }
    if (task.logRelPath) {
      const sess = this.store.getSession(sessionId);
      if (sess) {
        try {
          const abs = await safeResolveReal(sess.workspaceDir, task.logRelPath);
          const raw = await fs.readFile(abs, 'utf8');
          return { task, outputTail: raw.slice(-tailChars) };
        } catch (error) {
          console.warn('Task log unavailable', taskId, error);
        }
      }
    }
    return { task, outputTail: task.resultSummary ?? task.error ?? '' };
  }

  sendInput(sessionId: string, taskId: string, input: string): { ok: boolean } {
    const handle = this.liveHandles.get(taskId);
    if (!handle || handle.record.sessionId !== sessionId || handle.record.status !== 'running') {
      throw new Error(`任务 ${taskId} 未在运行中`);
    }
    if (!handle.child || !handle.child.stdin || handle.child.stdin.destroyed) {
      throw new Error(`任务 ${taskId} 不支持标准输入`);
    }
    handle.child.stdin.write(input);
    return { ok: true };
  }

  killTask(sessionId: string, taskId: string, reason = '已被手动终止'): AsyncTaskRecord {
    const existing = this.store.async.getTask(taskId);
    if (!existing || existing.sessionId !== sessionId) {
      throw new Error(`异步任务 ${taskId} 不存在`);
    }
    const handle = this.liveHandles.get(taskId);
    if (handle) {
      handle.record.status = 'killed';
      this.clearHandleTimers(handle);
      if (handle.child) killProcessTree(handle.child);
      if (handle.abortController) handle.abortController.abort();
      if (handle.logStream) handle.logStream.end();
      this.liveHandles.delete(taskId);
    }
    if (existing.status === 'running') {
      const now = new Date().toISOString();
      existing.status = 'killed';
      existing.error = reason;
      existing.updatedAt = now;
      existing.endedAt = now;
      this.store.async.saveTask(existing);
      this.syncSessionWaitingStatus(sessionId);
      this.onTaskEvent?.(sessionId, { type: 'async_task_completed', task: existing });
    }
    return existing;
  }

  killBranchTasks(sessionId: string, branchId: string): number {
    let killed = 0;
    for (const task of this.store.async.listRunningTasks(sessionId)) {
      if (task.branchId === branchId) {
        this.killTask(sessionId, task.id, `探索分支 ${branchId} 已终止`);
        killed++;
      }
    }
    return killed;
  }

  killSessionTasks(sessionId: string): number {
    this.cancelPendingWakeups(sessionId);
    let killed = 0;
    for (const task of this.store.async.listRunningTasks(sessionId)) {
      this.killTask(sessionId, task.id, '会话关闭或清理');
      killed++;
    }
    return killed;
  }

  activate(): void {
    this.disposed = false;
  }

  resetForMount(): void {
    this.disposed = false;
  }

  disposeAll(): void {
    this.disposed = true;
    for (const timer of this.coalesceTimers.values()) clearTimeout(timer);
    this.coalesceTimers.clear();
    for (const [id, handle] of this.liveHandles.entries()) {
      this.clearHandleTimers(handle);
      if (handle.child) killProcessTree(handle.child);
      if (handle.abortController) handle.abortController.abort();
      if (handle.logStream) handle.logStream.end();
      this.liveHandles.delete(id);
    }
  }

  private clearHandleTimers(handle: LiveTaskHandle): void {
    if (handle.timerHandle) {
      clearTimeout(handle.timerHandle);
      handle.timerHandle = undefined;
    }
    if (handle.watchdogHandle) {
      clearTimeout(handle.watchdogHandle);
      handle.watchdogHandle = undefined;
    }
  }

  private cancelMatchingConditionalTimers(sessionId: string, completedTaskId: string): void {
    for (const [id, handle] of this.liveHandles.entries()) {
      if (handle.record.sessionId !== sessionId || handle.record.kind !== 'timer') continue;
      if (handle.cancelOn === 'any' || handle.cancelOn === completedTaskId) {
        this.clearHandleTimers(handle);
        this.liveHandles.delete(id);
        const now = new Date().toISOString();
        handle.record.status = 'killed';
        handle.record.resultSummary = `因任务 ${completedTaskId} 先完成而提前取消`;
        handle.record.updatedAt = now;
        handle.record.endedAt = now;
        this.store.async.saveTask(handle.record);
      }
    }
  }

  private syncSessionWaitingStatus(sessionId: string): void {
    const sess = this.store.getSession(sessionId);
    if (!sess) return;
    if (this.runManager.isRunning(sessionId)) return;
    const hasPending = this.hasPendingFiniteTasks(sessionId);
    if (hasPending && sess.status === 'idle') {
      sess.status = 'waiting_async';
      sess.updatedAt = new Date().toISOString();
      this.store.saveSession(sess);
    } else if (!hasPending && sess.status === 'waiting_async') {
      sess.status = 'idle';
      sess.updatedAt = new Date().toISOString();
      this.store.saveSession(sess);
    }
  }

  private deliverNotification(
    sessionId: string,
    sourceTaskId: string,
    kind: InboxEventKind,
    message: string,
  ): void {
    this.cancelMatchingConditionalTimers(sessionId, sourceTaskId);
    this.store.async.enqueueInbox({ sessionId, sourceTaskId, kind, message });
    if (!this.runManager.isRunning(sessionId)) this.scheduleWakeup(sessionId);
  }

  scheduleWakeup(sessionId: string): void {
    if (this.disposed || !this.store.async.listPendingInbox(sessionId)
      .some(e => e.kind !== 'steer' && e.kind !== 'follow_up')) return;
    if (this.coalesceTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.coalesceTimers.delete(sessionId);
      this.flushInboxWakeup(sessionId);
    }, COALESCE_MS);
    timer.unref?.();
    this.coalesceTimers.set(sessionId, timer);
  }

  private flushInboxWakeup(sessionId: string): void {
    if (this.disposed) return;
    const pending = this.store.async.listPendingInbox(sessionId).filter(e => e.kind !== 'steer' && e.kind !== 'follow_up');
    if (pending.length === 0) {
      this.syncSessionWaitingStatus(sessionId);
      return;
    }

    if (this.runManager.isRunning(sessionId)) return;

    const ids = pending.map((p) => p.id);
    const mergedPrompt = [
      `[系统异步唤醒通知：收到 ${pending.length} 条后台任务事件]`,
      ...pending.map((p, idx) => `${idx + 1}. (${p.kind}) ${p.message}`),
      '请基于以上后台任务最新结果继续处理当前目标；如仍有其他后台任务未结束，可继续等待或做其他并行工作。',
    ].join('\n');

    if (this.wakeupDispatcher) {
      void Promise.resolve().then(() => this.wakeupDispatcher!(sessionId, mergedPrompt, ids)).catch((error) => {
        console.error('Inbox wakeup failed', sessionId, error);
        this.syncSessionWaitingStatus(sessionId);
      });
    }
  }

  /**
   * Executes a shell command with Antigravity-style `waitMsBeforeAsync` auto-backgrounding.
   * Fast commands complete synchronously; long commands automatically promote to an AsyncTask
   * and trigger reactive wakeup upon completion.
   */
  async runAsyncCommand(params: {
    sessionId: string;
    branchId?: string | null;
    workspaceDir: string;
    command: string;
    cwd?: string;
    title?: string;
    waitMsBeforeAsync?: number;
    isDaemon?: boolean;
    notificationTimeoutSec?: number;
  }): Promise<{
    taskId: string;
    status: 'completed' | 'failed' | 'running';
    backgrounded: boolean;
    isDaemon: boolean;
    exitCode?: number;
    output: string;
    logRelPath: string;
  }> {
    const taskId = newId('atask');
    const resolvedCwd = params.cwd
      ? await safeResolveReal(params.workspaceDir, params.cwd)
      : path.resolve(params.workspaceDir);
    const logRelPath = `.o-artifacts/task_${taskId}.log`;
    const logAbsPath = await safeResolveReal(params.workspaceDir, logRelPath);
    await fs.mkdir(path.dirname(logAbsPath), { recursive: true });
    const logStream = createWriteStream(logAbsPath, { flags: 'wx', mode: 0o600 });
    let logError: Error | undefined;
    const flushed = finished(logStream).catch(error => {
      logError = error;
      console.error('Command log failed', taskId, error);
    });

    const isDaemon = Boolean(params.isDaemon);
    const waitMs = Math.min(15_000, Math.max(200, Number(params.waitMsBeforeAsync ?? (isDaemon ? 500 : 5000))));
    const title = params.title?.trim() || params.command.trim();
    const now = new Date().toISOString();

    const child =
      process.platform === 'win32'
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', params.command], {
            cwd: resolvedCwd,
            env: buildSanitizedEnv(), windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        : spawn('/bin/sh', ['-c', params.command], {
            cwd: resolvedCwd,
            env: buildSanitizedEnv(), detached: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });

    let spawnError: Error | undefined;
    child.on('error', error => { spawnError = error; });
    const record: AsyncTaskRecord = {
      id: taskId,
      sessionId: params.sessionId,
      branchId: params.branchId ?? null,
      kind: 'command',
      title,
      command: params.command,
      isDaemon,
      status: 'running',
      pid: child.pid,
      logRelPath,
      notificationTimeoutSec: params.notificationTimeoutSec,
      ownerRuntimeId: this.runtimeId,
      ownerPid: process.pid,
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.store.async.saveTask(record);
    } catch (error) {
      killProcessTree(child);
      logStream.end();
      await flushed;
      throw error;
    }

    const handle: LiveTaskHandle = {
      record,
      child,
      logStream,
      logAbsPath,
      tailBuffer: '',
    };
    this.liveHandles.set(taskId, handle);
    this.onTaskEvent?.(params.sessionId, { type: 'async_task_started', task: record });

    let backgrounded = false;
    let settled = false;

    const onChunk = (text: string) => {
      handle.tailBuffer = appendTail(handle.tailBuffer, text);
      if (!logStream.destroyed && !logStream.writableEnded) logStream.write(text);
    };
    child.stdout?.setEncoding('utf8').on('data', onChunk);
    child.stderr?.setEncoding('utf8').on('data', onChunk);

    return new Promise((resolve) => {
      const finishSync = () => {
        if (settled) return;
        settled = true;
        resolve({
          taskId,
          status: record.status === 'completed' ? 'completed' : 'failed',
          backgrounded: false,
          isDaemon,
          exitCode: record.exitCode,
          output: handle.tailBuffer,
          logRelPath,
        });
      };

      const waitTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        backgrounded = true;
        // Attach optional watchdog notification if requested for non-daemon tasks
        if (!isDaemon && params.notificationTimeoutSec && params.notificationTimeoutSec > 0) {
          const watchMs = Math.min(3600, params.notificationTimeoutSec) * 1000;
          handle.watchdogHandle = setTimeout(() => {
            if (handle.record.status !== 'running') return;
            this.deliverNotification(
              params.sessionId,
              taskId,
              'task_timeout_notice',
              `后台命令「${title}」(${taskId}) 已运行超过 ${params.notificationTimeoutSec} 秒仍未退出。最新输出：\n${handle.tailBuffer || '(暂无新输出)'}\n日志路径：${logRelPath}`,
            );
          }, watchMs);
          handle.watchdogHandle.unref?.();
        }
        resolve({
          taskId,
          status: 'running',
          backgrounded: true,
          isDaemon,
          output: handle.tailBuffer,
          logRelPath,
        });
      }, waitMs);
      waitTimer.unref?.();

      let finalizing = false;
      const finalize = async (code: number | null, errObj?: Error) => {
        if (finalizing) return;
        finalizing = true;
        clearTimeout(waitTimer);
        this.clearHandleTimers(handle);
        logStream.end();
        await flushed;
        errObj ??= logError;
        if (this.disposed || record.status === 'killed') {
          finishSync();
          return;
        }
        const exitCode = code ?? undefined;
        const endIso = new Date().toISOString();
        record.exitCode = exitCode;
        record.status = exitCode === 0 && !errObj ? 'completed' : 'failed';
        record.resultSummary = handle.tailBuffer;
        if (errObj) record.error = errObj.message;
        record.updatedAt = endIso;
        record.endedAt = endIso;
        this.store.async.saveTask(record);
        this.liveHandles.delete(taskId);
        this.onTaskEvent?.(params.sessionId, { type: 'async_task_completed', task: record });

        if (!settled) {
          finishSync();
          return;
        }

        // Backgrounded task finished -> trigger reactive wakeup (skip clean exit for daemon unless crashed)
        if (backgrounded && (!isDaemon || record.status === 'failed')) {
          const preview = handle.tailBuffer || '(无输出)';
          const msg =
            record.status === 'completed'
              ? `后台命令「${title}」(${taskId}) 已完成 (exitCode=0)。尾部输出：\n${preview}\n完整日志：${logRelPath}`
              : `后台命令「${title}」(${taskId}) 执行失败 (exitCode=${exitCode})。尾部输出：\n${preview}\n完整日志：${logRelPath}`;
          this.deliverNotification(
            params.sessionId,
            taskId,
            record.status === 'completed' ? 'task_completed' : 'task_failed',
            msg,
          );
        } else {
          this.syncSessionWaitingStatus(params.sessionId);
        }
      };

      child.on('close', (code, signal) => {
        void finalize(code, spawnError ?? (signal ? new Error('Command terminated: ' + signal) : undefined))
          .catch(error => {
            console.error('Task finalization failed', taskId, error);
            this.liveHandles.delete(taskId);
            record.status = 'failed';
            finishSync();
          });
      });
    });
  }

  /**
   * Launches an isolated parallel subagent in the background and wakes up the parent session
   * when it finishes. Preserves subagent conversation history for `messageSubagent`.
   */
  async launchSubagent(params: {
    sessionId: string;
    branchId?: string | null;
    workspaceDir: string;
    role: string;
    prompt: string;
    existingTaskId?: string;
  }): Promise<AsyncTaskRecord> {
    if (!this.subagentExecutor) {
      throw new Error('子代理执行器尚未挂载');
    }
    const taskId = params.existingTaskId ?? newId('sub');
    const logRelPath = `.o-artifacts/subagent_${taskId}.log`;
    const logAbsPath = await safeResolveReal(params.workspaceDir, logRelPath);
    await fs.mkdir(path.dirname(logAbsPath), { recursive: true });
    // The workspace is mutable by tools. Only replay history committed by the server.
    const historyKey = 'subagent-history:' + JSON.stringify([params.sessionId, taskId]);
    let priorHistory: ChatMessage[] = [];
    if (params.existingTaskId) {
      if (this.liveHandles.has(taskId)) throw new Error('子任务仍在运行');
      const previous = this.store.async.getTask(taskId);
      if (previous) {
        if (previous.sessionId !== params.sessionId || previous.kind !== 'subagent') throw new Error('子任务不匹配');
        priorHistory = this.store.getSetting<ChatMessage[]>(historyKey, []);
      }
    }

    const now = new Date().toISOString();
    const record: AsyncTaskRecord = {
      id: taskId,
      sessionId: params.sessionId,
      branchId: params.branchId ?? null,
      kind: 'subagent',
      title: `子代理 / ${params.role}`,
      role: params.role,
      prompt: params.prompt,
      isDaemon: false,
      status: 'running',
      logRelPath,
      ownerRuntimeId: this.runtimeId,
      ownerPid: process.pid,
      createdAt: now,
      updatedAt: now,
    };
    this.store.async.saveTask(record);

    const abortController = new AbortController();
    const handle: LiveTaskHandle = {
      record,
      abortController,
      logAbsPath,
      tailBuffer: '',
    };
    this.liveHandles.set(taskId, handle);
    this.onTaskEvent?.(params.sessionId, { type: 'async_task_started', task: record });

    void this.subagentExecutor({
      sessionId: params.sessionId,
      taskId,
      role: params.role,
      prompt: params.prompt,
      history: [...priorHistory],
      signal: abortController.signal,
    })
      .then(async (res) => {
        if (this.disposed || record.status === 'killed') return;
        const endIso = new Date().toISOString();
        handle.tailBuffer = res.reply.slice(-MAX_TAIL_CHARS);
        await fs.writeFile(logAbsPath, `# ${record.title}\n\n${res.reply}\n`, 'utf8');
        if (abortController.signal.aborted) return;
        record.status = 'completed';
        record.resultSummary = res.reply;
        record.updatedAt = endIso;
        record.endedAt = endIso;
        this.store.withSessionWrite(() => {
          this.store.setSetting(historyKey, res.history);
          this.store.async.saveTask(record);
          if (this.store.async.getTask(taskId)?.status !== 'completed' ||
              JSON.stringify(this.store.getSetting(historyKey, null)) !== JSON.stringify(res.history))
            throw new Error('Subagent result persistence failed');
        });
        this.liveHandles.delete(taskId);
        this.onTaskEvent?.(params.sessionId, { type: 'async_task_completed', task: record });
        this.deliverNotification(
          params.sessionId,
          taskId,
          'task_completed',
          `异步子代理「${params.role}」(${taskId}, 工具调用 ${res.toolCalls} 次) 已返回结论：\n${res.reply}\n完整记录：${logRelPath}`,
        );
      })
      .catch((err) => {
        if (this.disposed || record.status === 'killed') return;
        if (this.liveHandles.get(taskId) !== handle) throw err;
        const endIso = new Date().toISOString();
        const errMsg = err instanceof Error ? err.message : String(err);
        record.status = 'failed';
        record.error = errMsg;
        record.updatedAt = endIso;
        record.endedAt = endIso;
        this.store.async.saveTask(record);
        this.liveHandles.delete(taskId);
        this.onTaskEvent?.(params.sessionId, { type: 'async_task_completed', task: record });
        this.deliverNotification(
          params.sessionId,
          taskId,
          'task_failed',
          `异步子代理「${params.role}」(${taskId}) 执行失败：${errMsg}`,
        );
      }).catch(error => {
        if (this.liveHandles.get(taskId) === handle) this.liveHandles.delete(taskId);
        console.error('Subagent finalization failed', taskId, error);
      });

    return record;
  }

  /**
   * Schedules a one-shot non-blocking wakeup timer (replaces shell `sleep`).
   * Optional `cancelOn`: `'any'` or a specific `taskId` cancels this timer early when matched.
   */
  scheduleTimer(params: {
    sessionId: string;
    branchId?: string | null;
    durationSeconds: number;
    prompt: string;
    cancelOn?: string;
  }): AsyncTaskRecord {
    const secs = Math.min(3600, Math.max(0.1, Number(params.durationSeconds)));
    const taskId = newId('tmr');
    const now = new Date().toISOString();
    const record: AsyncTaskRecord = {
      id: taskId,
      sessionId: params.sessionId,
      branchId: params.branchId ?? null,
      kind: 'timer',
      title: `定时唤醒 (${secs}s)`,
      prompt: params.prompt.trim(),
      isDaemon: false,
      status: 'running',
      ownerRuntimeId: this.runtimeId,
      ownerPid: process.pid,
      createdAt: now,
      updatedAt: now,
    };
    this.store.async.saveTask(record);

    const handle: LiveTaskHandle = {
      record,
      tailBuffer: '',
      cancelOn: params.cancelOn || 'never',
    };
    handle.timerHandle = setTimeout(() => {
      if (this.disposed || record.status !== 'running') return;
      this.liveHandles.delete(taskId);
      const endIso = new Date().toISOString();
      record.status = 'completed';
      record.resultSummary = params.prompt.trim();
      record.updatedAt = endIso;
      record.endedAt = endIso;
      this.store.async.saveTask(record);
      this.onTaskEvent?.(params.sessionId, { type: 'async_task_completed', task: record });
      this.deliverNotification(
        params.sessionId,
        taskId,
        'timer_fired',
        `定时唤醒 (${taskId}, ${secs}s) 已触发：${params.prompt.trim()}`,
      );
    }, Math.round(secs * 1000));
    handle.timerHandle.unref?.();

    this.liveHandles.set(taskId, handle);
    this.onTaskEvent?.(params.sessionId, { type: 'async_task_started', task: record });
    return record;
  }
}

function makeContract(
  id: string,
  name: string,
  description: string,
  effectClass: CapabilityContract['effectClass'],
  properties: Record<string, JsonSchema>,
  required: string[] = [],
): CapabilityContract {
  const now = new Date().toISOString();
  return {
    id,
    name,
    version: '2.1.0',
    tier: 'BUILTIN',
    digest: computeDigest({ id, name, properties, required }),
    runtimeScope: 'portable',
    effectClass,
    description,
    tags: ['core', 'async-tasks'],
    inputSchema: {
      type: 'object',
      properties,
      required,
    },
    outputSchema: { type: 'object' },
    permissions: {
      fsReadPaths: ['.'],
      fsWritePaths: ['.o-artifacts'],
      netHttpsHosts: [],
      secretNames: [],
      trustedCommands: [],
      maxMemoryMb: 256,
      timeoutMs: 30_000,
    },
    status: 'active',
    evidenceCount: 1,
    createdAt: now,
    updatedAt: now,
  };
}

export function createAsyncTasksPlugin(params: {
  coordinator: AsyncTaskCoordinator;
  store: HarnessStore;
}): KernelPlugin {
  const { coordinator, store } = params;
  return {
    id: 'core:async-tasks',
    name: '异步任务与响应式唤醒引擎',
    provides: ['async.coordinator'],
    setup(kernel, scope) {
      coordinator.resetForMount();
      kernel.provideService(scope, 'async.coordinator', coordinator);
      coordinator.activate();
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.async.run_command',
          'run_async_command',
          '执行支持自动转后台的命令：在 waitMsBeforeAsync 内完成则同步返回，否则自动转入后台并在完成后主动唤醒主 Agent（无需轮询）。常驻开发服务器请设 isDaemon=true。',
          'irreversible',
          {
            command: { type: 'string', description: '要执行的 Shell / PowerShell 命令' },
            cwd: { type: 'string', description: '可选相对工作区子目录' },
            title: { type: 'string', description: '简洁的 2~6 字任务标题（用于 UI 展示）' },
            waitMsBeforeAsync: {
              type: 'number',
              description: '同步等待毫秒数（200~15000，默认 5000；超时后自动转后台并立即返回 taskId）',
            },
            isDaemon: {
              type: 'boolean',
              description: '是否为常驻后台服务（如 dev server / watcher），常驻服务不会在正常退出时唤醒',
            },
            notificationTimeoutSec: {
              type: 'number',
              description: '可选看门狗秒数：超过该时长仍未结束时主动推送一条进度提醒（替代轮询）',
            },
          },
          ['command'],
        ),
        async (args, ctx) => {
          const sessionId = ctx.sessionId ?? ctx.taskId;
          const sess = store.getSession(sessionId);
          const res = await coordinator.runAsyncCommand({
            sessionId,
            branchId: sess?.activeBranchId ?? null,
            workspaceDir: ctx.workspaceDir,
            command: String(args.command ?? ''),
            cwd: args.cwd ? String(args.cwd) : undefined,
            title: args.title ? String(args.title) : undefined,
            waitMsBeforeAsync: args.waitMsBeforeAsync !== undefined ? Number(args.waitMsBeforeAsync) : undefined,
            isDaemon: Boolean(args.isDaemon),
            notificationTimeoutSec:
              args.notificationTimeoutSec !== undefined ? Number(args.notificationTimeoutSec) : undefined,
          });
          return {
            output: res,
            summary: res.backgrounded
              ? `命令已自动转后台运行 (${res.taskId})，完成后将主动唤醒`
              : `命令同步完成 (${res.taskId}, exitCode=${res.exitCode ?? 'unknown'})`,
          };
        },
      );

      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.async.manage_task',
          'manage_task',
          '管理当前会话的后台异步任务（命令/子代理/定时器）：list 查看列表，status 读取尾部日志，send_input 向交互进程发送输入，kill 终止任务。请勿循环轮询，系统会在任务结束时自动唤醒你。',
          'compensatable',
          {
            action: { type: 'string', enum: ['list', 'status', 'send_input', 'kill'] },
            taskId: { type: 'string', description: '目标任务 ID（status / send_input / kill 必填）' },
            input: { type: 'string', description: 'send_input 时发送给进程 stdin 的内容' },
            tailChars: { type: 'number', description: 'status 返回日志尾部最大字符数（默认 4000）' },
          },
          ['action'],
        ),
        async (args, ctx) => {
          const sessionId = ctx.sessionId ?? ctx.taskId;
          const action = String(args.action ?? 'list');
          if (action === 'list') {
            const tasks = coordinator.listTasks(sessionId);
            return {
              output: { count: tasks.length, tasks },
              summary: `列出 ${tasks.length} 个异步任务`,
            };
          }
          const taskId = String(args.taskId ?? '');
          if (!taskId) throw new Error('缺少 taskId 参数');
          if (action === 'status') {
            const res = await coordinator.getTaskStatus(
              sessionId,
              taskId,
              args.tailChars ? Number(args.tailChars) : 4000,
            );
            return {
              output: res,
              summary: `查看任务 ${taskId} 状态 (${res.task.status})`,
            };
          }
          if (action === 'send_input') {
            const res = coordinator.sendInput(sessionId, taskId, String(args.input ?? ''));
            return { output: res, summary: `已向任务 ${taskId} 发送输入` };
          }
          if (action === 'kill') {
            const task = coordinator.killTask(sessionId, taskId);
            return { output: { ok: true, task }, summary: `已终止任务 ${taskId}` };
          }
          throw new Error(`不支持的 manage_task action: ${action}`);
        },
      );

      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.async.schedule_timer',
          'schedule_timer',
          '设置一次性非阻塞定时唤醒（严禁使用 shell sleep 替代）。到期后系统将携带 prompt 主动唤醒主 Agent；设置 cancelOn 可在匹配后台任务先完成时自动取消。',
          'read_only',
          {
            durationSeconds: { type: 'number', description: '等待秒数（1~3600）' },
            prompt: { type: 'string', description: '唤醒时投递给自己的提示信息' },
            cancelOn: {
              type: 'string',
              description: "可选提前取消条件：'never'（默认）、'any'（任意后台任务通知到达即取消）、或具体 taskId",
            },
          },
          ['durationSeconds', 'prompt'],
        ),
        async (args, ctx) => {
          const sessionId = ctx.sessionId ?? ctx.taskId;
          const sess = store.getSession(sessionId);
          const task = coordinator.scheduleTimer({
            sessionId,
            branchId: sess?.activeBranchId ?? null,
            durationSeconds: Number(args.durationSeconds ?? 10),
            prompt: String(args.prompt ?? '定时检查'),
            cancelOn: args.cancelOn ? String(args.cancelOn) : undefined,
          });
          return {
            output: { ok: true, task },
            summary: `已设置 ${args.durationSeconds}s 后定时唤醒 (${task.id})`,
          };
        },
      );

      scope.effect('dispose-async-tasks-coordinator', () => coordinator.disposeAll());
    },
  };
}
