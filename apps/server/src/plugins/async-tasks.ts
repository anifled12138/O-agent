import { promises as fs } from 'node:fs';
import {
  normalizeExitCode, safeResolveReal, scheduleDeadline, readCommandTail, waitForCommand,
  type AsyncCommandAdoptionPort, type BackgroundCommandHandle, type BackgroundCommandSnapshot,
  type KernelPlugin, type TerminalExecutor,
} from '@harness/kernel';
import { notificationBatch, takePreview, taskNotification } from '../task-notification.js';
import path from 'node:path';
import {
  computeDigest,
  newId,
  type CapabilityContract,
  type ChatMessage,
  type JsonSchema,
} from '@harness/protocol';
import type { HarnessStore } from '../store.js';
import type { ActiveRunManager } from '../run-manager.js';
import type { AsyncTaskRecord } from '../store-async.js';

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
  command?: BackgroundCommandHandle;
  finalized?: Promise<void>;
  abortController?: AbortController;
  cancelTimer?: () => void;
  cancelOn?: string;
  killReason?: string;
}

// Existing session-level debounce window for concurrent completions.
const COALESCE_MS = 250;

/**
 * Antigravity-style Reactive Async Task Coordinator (`core:async-tasks`).
 * - Supports auto-backgrounding shell commands (`waitMsBeforeAsync`), daemon processes (`isDaemon`),
 *   parallel async subagents (`launchSubagent` + `messageSubagent`), and conditional one-shot timers (`scheduleTimer`).
 * - Eliminates LLM polling loops: completed/failed tasks or watchdog timers post to a durable
 *   `session_inbox`, coalesce concurrent completions within 250ms, and automatically either steer
 *   an active run or wake up an idle/waiting_async session.
 */
export class AsyncTaskCoordinator implements AsyncCommandAdoptionPort {
  private executor?: () => TerminalExecutor;
  setExecutor(resolve: () => TerminalExecutor) { this.executor = resolve; }
  private get budget() { return this.store.async.previewBudget; }

  // A pending launch owns cancellation until adoption or foreground settlement.
  private readonly launches = new Set<{
    sessionId: string; branchId?: string | null; controller: AbortController; settled: Promise<void>;
  }>();
  private async cancelLaunches(sessionId?: string, branchId?: string) {
    const pending = [...this.launches].filter(p => (!sessionId || p.sessionId === sessionId) &&
      (!branchId || p.branchId === branchId));
    for (const p of pending) p.controller.abort();
    await Promise.all(pending.map(p => p.settled));
  }

  private readonly liveHandles = new Map<string, LiveTaskHandle>();
  private readonly coalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;
  private wakeupDispatcher?: (sessionId: string, notificationPrompt: string, ids: string[]) => void | Promise<void>;
  private subagentExecutor?: SubagentExecutor;
  private onTaskEvent?: (sessionId: string, event: { type: 'async_task_started' | 'async_task_completed'; task: AsyncTaskRecord; message?: string }) => void;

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
    fn: (sessionId: string, event: { type: 'async_task_started' | 'async_task_completed'; task: AsyncTaskRecord; message?: string }) => void,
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
    return this.store.async.listTasksBySession(sessionId);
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
    if (!Number.isSafeInteger(tailChars) || tailChars < 0) throw new RangeError('Invalid tailChars');
    const session = this.store.getSession(sessionId);
    if (task.logRelPath && session) {
      try {
        const tail = await readCommandTail(session.workspaceDir, task.logRelPath, tailChars);
        return { task, outputTail: tail.output };
      } catch (error) {
        console.warn('Task log unavailable', taskId, error);
      }
    }
    return { task, outputTail: tailChars ? (task.resultSummary ?? task.error ?? '').slice(-tailChars) : '' };
  }

  private commandRecord(sessionId: string, id: string) {
    const record = this.store.async.getTask(id);
    if (!record || record.sessionId !== sessionId || record.kind !== 'command' || !record.logRelPath)
      throw new Error('Unknown background process');
    return record;
  }

  private snapshot(t: AsyncTaskRecord): BackgroundCommandSnapshot {
    return {
      wakePolicy: t.wakePolicy, id: t.id, command: t.command ?? '', startedAt: t.createdAt, endedAt: t.endedAt,
      pid: t.pid, logRelPath: t.logRelPath!, sandboxBackend: t.sandboxBackend, error: t.error,
      exitCode: t.exitCode ?? null, status: t.status === 'running' ? 'running' : 'exited',
    };
  }

  async getCommand(sessionId: string, id: string) {
    const live = this.liveHandles.get(id);
    if (live?.record.sessionId === sessionId && live.command?.settled) await live.finalized;
    return this.snapshot(this.commandRecord(sessionId, id));
  }

  async listCommands(sessionId: string) {
    return this.listTasks(sessionId).filter(t => t.kind === 'command' && t.logRelPath).map(t => this.snapshot(t));
  }

  async readCommand(sessionId: string, id: string, chars: number) {
    const task = this.commandRecord(sessionId, id);
    const live = this.liveHandles.get(id);
    if (live?.command) return live.command.readTail(chars);
    const session = this.store.getSession(sessionId);
    // Direct terminal leases may have a task identity without a chat session.
    const root = session?.workspaceDir ?? (id.startsWith('proc_') ? task.cwd : undefined);
    if (!root) throw new Error('Missing session');
    return readCommandTail(root, task.logRelPath!, chars);
  }

  async stopCommand(sessionId: string, id: string) {
    this.commandRecord(sessionId, id);
    return this.snapshot(await this.killTask(sessionId, id));
  }

  async sendInput(sessionId: string, taskId: string, input: string) {
    const h = this.liveHandles.get(taskId);
    if (!h || h.record.sessionId !== sessionId || !h.command?.supportsStdin || !h.command.sendInput)
      throw new Error('Command stdin unavailable');
    await h.command.sendInput(input);
    return { ok: true };
  }

  // Track 3 uses a synchronous cancellation acknowledgement for its own controller.
  cancelSubagent(sessionId: string, id: string) {
    const h = this.liveHandles.get(id);
    if (!h?.abortController || h.record.sessionId !== sessionId) throw new Error('Unknown subagent');
    this.cancelLocal(h, 'Subagent cancelled');
  }

  private cancelLocal(h: LiveTaskHandle, reason: string) {
    h.abortController?.abort();
    h.cancelTimer?.();
    this.finish(h, 'killed', '', reason);
  }

  async killTask(sessionId: string, taskId: string, reason = '已被手动终止'): Promise<AsyncTaskRecord> {
    const existing = this.store.async.getTask(taskId);
    if (!existing || existing.sessionId !== sessionId) throw new Error('Unknown task ' + taskId);
    if (existing.status !== 'running') return existing;
    const h = this.liveHandles.get(taskId);
    if (!h) throw new Error('Task has no live owner ' + taskId);
    if (h.command) {
      if (!h.command.settled && !h.killReason) {
        h.killReason = reason;
        try { await h.command.stop(); } catch (error) { h.killReason = undefined; throw error; }
      }
      await h.finalized;
    } else {
      this.cancelLocal(h, reason);
      await h.finalized;
    }
    const saved = this.store.async.getTask(taskId);
    if (!saved?.endedAt || saved.status === 'running') throw new Error('Task termination not verified');
    return saved;
  }

  private async killMatching(tasks: AsyncTaskRecord[], reason: string) {
    const results = await Promise.allSettled(tasks.map(t => this.killTask(t.sessionId, t.id, reason)));
    const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Task cleanup failed');
    return results.length;
  }

  async killBranchTasks(sessionId: string, branchId: string) {
    await this.cancelLaunches(sessionId, branchId);
    return this.killMatching(this.store.async.listRunningTasks(sessionId).filter(t => t.branchId === branchId),
      'Branch aborted ' + branchId);
  }

  async killSessionTasks(sessionId: string) {
    this.cancelPendingWakeups(sessionId);
    await this.cancelLaunches(sessionId);
    return this.killMatching(this.store.async.listRunningTasks(sessionId), 'Session closed');
  }

  activate() {
    if (this.disposed) {
      this.disposed = false;
      for (const id of this.store.async.pendingSessions()) this.runManager.resumePending(id);
    }
  }

  async disposeAll() {
    this.disposed = true;
    for (const timer of this.coalesceTimers.values()) clearTimeout(timer);
    this.coalesceTimers.clear();
    await this.cancelLaunches();
    await this.killMatching([...this.liveHandles.values()].map(h => h.record), 'Coordinator shutdown');
  }

  private publish(type: 'async_task_started' | 'async_task_completed', task: AsyncTaskRecord) {
    try { this.onTaskEvent?.(task.sessionId, { type, task: { ...task } }); }
    catch (error) { console.error('Task event failed', task.id, error); }
  }

  private finish(h: LiveTaskHandle, status: 'killed' | 'completed' | 'failed', text: string,
    error?: string, notify = false, truncated = false, exitCode?: number, history?: { key: string; value: ChatMessage[] }) {
    const now = new Date().toISOString();
    const task = { ...h.record, status, error, exitCode, updatedAt: now, endedAt: now,
      resultSummary: h.record.kind === 'timer' ? text : takePreview(text, this.budget) };
    const kind = task.kind === 'timer' ? 'timer_fired' : status === 'completed' ? 'task_completed' : 'task_failed';
    const timers = status === 'killed' ? [] : [...this.liveHandles.values()].filter(other =>
      other !== h && other.record.sessionId === task.sessionId &&
      (other.cancelOn === 'any' || other.cancelOn === task.id));
    const commit = () => {
      const changed = this.store.async.finalizeTaskAndEnqueueNotification(task, notify ? {
        kind, message: taskNotification(task, kind, text, truncated, this.budget),
      } : undefined, timers.map(timer => timer.record.id));
      if (!changed) throw new Error('Concurrent task finalization ' + task.id);
      if (history) {
        this.store.setSetting(history.key, history.value);
        if (JSON.stringify(this.store.getSetting(history.key, null)) !== JSON.stringify(history.value))
          throw new Error('Subagent history persistence failed');
      }
    };
    if (history) this.store.withSessionWrite(commit);
    else commit();
    for (const entry of [h, ...timers]) {
      entry.cancelTimer?.();
      this.liveHandles.delete(entry.record.id);
      this.publish('async_task_completed', this.store.async.getTask(entry.record.id)!);
    }
    if (notify) this.scheduleWakeup(task.sessionId);
    this.syncSessionWaitingStatus(task.sessionId);
  }

  private syncSessionWaitingStatus(sessionId: string): void {
    const sess = this.store.getSession(sessionId);
    if (!sess) return;
    if (this.runManager.isRunning(sessionId)) return;
    const hasPending = this.hasPendingFiniteTasks(sessionId);
    if (hasPending && sess.status === 'idle') {
      sess.status = 'waiting_async';
      sess.updatedAt = new Date().toISOString();
      this.store.updateSessionStatus(sess.id, sess.status);
    } else if (!hasPending && sess.status === 'waiting_async') {
      sess.status = 'idle';
      sess.updatedAt = new Date().toISOString();
      this.store.updateSessionStatus(sess.id, sess.status);
    }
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

    if (!this.runManager.canDispatch(sessionId) || this.store.runtime.getActiveLease(sessionId) ||
        this.store.runtime.pendingEffects(sessionId).length) return;

    const ids = pending.map((p) => p.id);
    const mergedPrompt = [
      `[系统异步唤醒通知：收到 ${pending.length} 条后台任务事件]`,
      ...notificationBatch(pending, this.budget),
      '只处理尚未完成的目标。若结果已验证成功，简短报告并结束，不要重复执行或再派生收尾验证。确需后台收尾时传 wakeOnCompletion=false。',
    ].join('\n');

    if (this.wakeupDispatcher) {
      void this.runManager.dispatchIdle(sessionId, () => this.wakeupDispatcher!(sessionId, mergedPrompt, ids)).catch((error) => {
        console.error('Inbox wakeup failed', sessionId, error);
        this.syncSessionWaitingStatus(sessionId);
      });
    }
  }

  async adoptCommand(command: BackgroundCommandHandle, options: {
    isDaemon: boolean; notificationTimeoutSec?: number; title?: string; foreground?: boolean; wakeOnCompletion?: boolean;
  }) {
    if (this.disposed) throw new Error('Coordinator unavailable');
    const { id, sessionId, startedAt } = command;
    const session = this.store.getSession(sessionId);
    const watch = options.notificationTimeoutSec;
    const wakePolicy = options.wakeOnCompletion === false ? 'notify'
      : options.wakeOnCompletion === true || !this.store.async.wakeDepth(sessionId) ? 'wake' : 'failure';
    if (watch !== undefined && (!Number.isFinite(watch * 1000) || watch < 0))
      throw new RangeError('Invalid notificationTimeoutSec');
    const record: AsyncTaskRecord = {
      id, sessionId, branchId: command.branchId ?? session?.activeBranchId ?? null, kind: 'command',
      title: options.title?.trim() || command.command, command: command.command, cwd: command.cwd,
      sandboxBackend: command.sandboxBackend, isDaemon: options.isDaemon, status: 'running',
      wakePolicy, pid: command.pid, logRelPath: command.logRelPath, notificationTimeoutSec: watch,
      ownerRuntimeId: this.runtimeId, ownerPid: process.pid, createdAt: startedAt, updatedAt: startedAt,
    };
    this.store.withSessionWrite(() => {
      if (this.store.async.getTask(id)) throw new Error('Duplicate command ' + id);
      this.store.async.saveTask(record);
      const saved = this.commandRecord(sessionId, id);
      if (saved.status !== 'running' || saved.wakePolicy !== wakePolicy || saved.pid !== command.pid || saved.logRelPath !== command.logRelPath)
        throw new Error('Command adoption verification failed');
    });
    const h: LiveTaskHandle = { record, command };
    this.liveHandles.set(id, h);
    h.finalized = command.completion.then(async result => {
      h.cancelTimer?.();
      let error = result.error;
      let tail;
      try { tail = await command.readTail(this.budget.chars); }
      catch (err) { error = 'Log unavailable: ' + String(err); }
      const status = h.killReason ? 'killed' : result.exitCode === 0 && !error && !result.timedOut ? 'completed' : 'failed';
      this.finish(h, status, tail?.output || error || '', h.killReason ?? error ?? (result.timedOut ? 'Timeout' : undefined),
        !options.foreground && wakePolicy !== 'notify' &&
          (status === 'failed' || (status === 'completed' && !record.isDaemon && wakePolicy === 'wake')),
        tail?.truncated, normalizeExitCode(result.exitCode) ?? undefined);
    });
    void h.finalized.catch(error => console.error('Command finalization failed', id, error));
    if (watch && wakePolicy === 'wake' && !record.isDaemon && !options.foreground) {
      h.cancelTimer = scheduleDeadline(watch * 1000, () => {
        void command.readTail(this.budget.chars).then(tail => {
          if (this.liveHandles.get(id) !== h || command.settled || h.killReason) return;
          const kind = 'task_timeout_notice';
          this.store.async.enqueueInbox({ sessionId, sourceTaskId: id, kind,
            message: taskNotification(record, kind, tail.output, tail.truncated, this.budget) });
          this.scheduleWakeup(sessionId);
        }).catch(error => console.error('Task watchdog failed', id, error));
      }, true);
    }
    this.publish('async_task_started', record);
    if (!options.foreground && !command.settled) {
      try { this.syncSessionWaitingStatus(sessionId); }
      catch (error) { console.error('Session waiting status update failed', sessionId, error); }
    }
    if (command.settled) await h.finalized;
    return this.getCommand(sessionId, id);
  }

  async runAsyncCommand(params: {
    sessionId: string;
    branchId?: string | null;
    workspaceDir: string;
    command: string;
    cwd?: string;
    signal?: AbortSignal;
    title?: string;
    waitMsBeforeAsync?: number;
    wakeOnCompletion?: boolean;
    isDaemon?: boolean;
    notificationTimeoutSec?: number;
  }): Promise<{
    taskId: string;
    processId: string;
    status: 'completed' | 'failed' | 'running';
    backgrounded: boolean;
    wakePolicy?: AsyncTaskRecord['wakePolicy'];
    isDaemon: boolean;
    exitCode?: number;
    output: string;
    truncated: boolean;
    sandboxBackend?: 'bwrap' | 'host';
    logRelPath: string;
  }> {
    if (typeof params.command !== 'string' || !params.command.trim()) throw new RangeError('执行命令不能为空');
    const taskId = newId('atask');
    const isDaemon = !!params.isDaemon;
    const wait = params.waitMsBeforeAsync ?? (isDaemon ? 0 : 5000);
    if (!Number.isSafeInteger(wait) || wait < 0) throw new RangeError('Invalid waitMsBeforeAsync');
    if (!this.executor || this.disposed) throw new Error('Terminal executor unavailable');
    const logRelPath = '.o-artifacts/task_' + taskId + '.log';
    const controller = new AbortController();
    const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
    let resolve!: () => void;
    const pending = {
      sessionId: params.sessionId, branchId: params.branchId ?? this.store.getSession(params.sessionId)?.activeBranchId,
      controller, settled: new Promise<void>(done => { resolve = done; }),
    };
    this.launches.add(pending);
    let cmd: Awaited<ReturnType<TerminalExecutor>> | undefined;
    let adopted = false;
    try {
      cmd = await this.executor()({ ...params, signal, branchId: pending.branchId ?? undefined,
        id: taskId, logRelPath, stdin: true });
      const done = await waitForCommand(cmd.handle, wait);
      signal.throwIfAborted();
      await this.adoptCommand(cmd.handle, { isDaemon, foreground: !!done, title: params.title,
        notificationTimeoutSec: params.notificationTimeoutSec, wakeOnCompletion: params.wakeOnCompletion });
      adopted = true;
      cmd.release();
      const tail = await cmd.handle.readTail(this.budget.chars);
      const output = takePreview(tail.output, this.budget);
      const entry = await this.getCommand(params.sessionId, taskId);
      const task = this.commandRecord(params.sessionId, taskId);
      return {
        taskId, processId: taskId, isDaemon, logRelPath, output, sandboxBackend: entry.sandboxBackend,
        truncated: tail.truncated || output !== tail.output,
        status: task.status === 'completed' ? 'completed' : task.status === 'running' ? 'running' : 'failed',
        wakePolicy: task.wakePolicy, backgrounded: entry.status === 'running', exitCode: task.exitCode,
      };
    } catch (error) {
      if (!adopted) await cmd?.handle.stop();
      throw error;
    } finally {
      cmd?.release();
      this.launches.delete(pending);
      resolve();
    }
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
    if (this.disposed) throw new Error('Coordinator unavailable');
    if (!this.subagentExecutor) {
      throw new Error('子代理执行器尚未挂载');
    }
    const { existingTaskId } = params;
    if (existingTaskId !== undefined && (
      typeof existingTaskId !== 'string' || !/^[\w.-]+$/.test(existingTaskId) ||
      existingTaskId === '.' || existingTaskId.includes('..')
    )) {
      throw new RangeError('无效的子代理任务 ID');
    }
    const taskId = existingTaskId ?? newId('sub');
    const logRelPath = `.o-artifacts/subagent_${taskId}.log`;
    const logAbsPath = await safeResolveReal(params.workspaceDir, logRelPath);
    await fs.mkdir(path.dirname(logAbsPath), { recursive: true });
    // The workspace is mutable by tools. Only replay history committed by the server.
    const historyKey = 'subagent-history:' + JSON.stringify([params.sessionId, taskId]);
    let priorHistory: ChatMessage[] = [];
    if (this.disposed) throw new Error('Coordinator unavailable');
    if (existingTaskId !== undefined) {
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
    };
    this.liveHandles.set(taskId, handle);
    this.publish('async_task_started', record);

    handle.finalized = this.subagentExecutor({
      sessionId: params.sessionId,
      taskId,
      role: params.role,
      prompt: params.prompt,
      history: [...priorHistory],
      signal: abortController.signal,
    })
      .then(async (res) => {
        if (abortController.signal.aborted) return;
        await fs.writeFile(logAbsPath, '# ' + record.title + '\n\n' + res.reply + '\n', 'utf8');
        if (abortController.signal.aborted) return;
        this.finish(handle, 'completed', record.title + '\n' + res.reply, undefined, true, false, undefined,
          { key: historyKey, value: res.history });
      })
      .catch(error => {
        if (abortController.signal.aborted) return;
        if (this.liveHandles.get(taskId) !== handle) throw error;
        this.finish(handle, 'failed', String(error), String(error), true);
      });
    void handle.finalized.catch(error => console.error('Subagent finalization failed', taskId, error));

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
    const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : '';
    if (!prompt) throw new RangeError('定时唤醒提示不能为空');
    const secs = Number(params.durationSeconds);
    if (!Number.isFinite(secs * 1000) || secs < 0) throw new RangeError('Invalid durationSeconds');
    if (this.disposed) throw new Error('Coordinator unavailable');
    const taskId = newId('tmr');
    const now = new Date().toISOString();
    const record: AsyncTaskRecord = {
      id: taskId,
      sessionId: params.sessionId,
      branchId: params.branchId ?? null,
      kind: 'timer',
      title: `定时唤醒 (${secs}s)`,
      prompt,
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
      cancelOn: params.cancelOn || 'never',
    };
    handle.cancelTimer = scheduleDeadline(secs * 1000, () => {
      if (this.disposed || this.liveHandles.get(taskId) !== handle) return;
      try { this.finish(handle, 'completed', prompt, undefined, true); }
      catch (error) { console.error('Timer finalization failed', taskId, error); }
    }, true);

    this.liveHandles.set(taskId, handle);
    this.publish('async_task_started', record);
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
      coordinator.setExecutor(() => kernel.services.require<TerminalExecutor>('terminal.executor'));
      kernel.provideService(scope, 'async.coordinator', coordinator);
      coordinator.activate();
      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.async.run_command',
          'run_async_command',
          '按当前终端沙箱策略执行，返回输出尾部预览和完整日志 logRelPath。在 waitMsBeforeAsync 内完成则同步返回，否则自动转入后台，按 wakeOnCompletion 策略通知（无需轮询）。常驻开发服务器请设 isDaemon=true。',
          'irreversible',
          {
            command: { type: 'string', description: '要执行的 Shell / PowerShell 命令（不能为空或仅含空白）' },
            cwd: { type: 'string', description: '可选相对工作区子目录' },
            title: { type: 'string', description: '简洁的任务标题（用于 UI 展示）' },
            wakeOnCompletion: { type: 'boolean', description: '收尾检查传 false 仅更新任务记录。需继续处理传 true。自动续跑中默认仅失败时唤醒；失败和显式续跑不按次数截断。' },
            waitMsBeforeAsync: {
              type: 'integer',
              description: '同步等待毫秒数（非负整数，默认 5000，常驻默认 0；超时后自动转后台并立即返回 taskId）',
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
            signal: ctx.signal,
            command: String(args.command ?? ''),
            cwd: args.cwd ? String(args.cwd) : undefined,
            title: args.title ? String(args.title) : undefined,
            waitMsBeforeAsync: args.waitMsBeforeAsync !== undefined ? Number(args.waitMsBeforeAsync) : undefined,
            isDaemon: Boolean(args.isDaemon),
            wakeOnCompletion: args.wakeOnCompletion as boolean | undefined,
            notificationTimeoutSec:
              args.notificationTimeoutSec !== undefined ? Number(args.notificationTimeoutSec) : undefined,
          });
          return {
            output: res,
            summary: res.backgrounded
              ? `命令已自动转后台运行 (${res.taskId})，通知策略 ${res.wakePolicy}`
              : `命令同步完成 (${res.taskId}, exitCode=${res.exitCode ?? 'unknown'})`,
          };
        },
      );

      kernel.registerScopedCapability(
        scope,
        makeContract(
          'core.async.manage_task',
          'manage_task',
          '管理当前会话的后台异步任务（命令/子代理/定时器）：list 查看列表，status 读取尾部日志，send_input 向交互进程发送输入，kill 终止任务。请勿循环轮询，任务结束按通知策略处理。',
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
              args.tailChars !== undefined ? Number(args.tailChars) : 4000,
            );
            return {
              output: res,
              summary: `查看任务 ${taskId} 状态 (${res.task.status})`,
            };
          }
          if (action === 'send_input') {
            const res = await coordinator.sendInput(sessionId, taskId, String(args.input ?? ''));
            return { output: res, summary: `已向任务 ${taskId} 发送输入` };
          }
          if (action === 'kill') {
            const task = await coordinator.killTask(sessionId, taskId);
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
            durationSeconds: { type: 'number', description: '等待秒数（非负秒数）' },
            prompt: { type: 'string', description: '唤醒时投递给自己的提示信息（去除首尾空白后不能为空）' },
            cancelOn: {
              type: 'string',
              description: "可选提前取消条件：'never'（默认）、'any'（任意后台任务完成或失败即取消）、或具体 taskId",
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
