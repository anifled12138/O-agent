import { newId } from '@harness/protocol';
import type { CapabilityHandler, KernelPlugin } from '../microkernel.js';
import { makeCoreContract, inlineBudget } from './shared.js';

import {
  createTerminalExecutor, waitForCommand, type AsyncCommandAdoptionPort,
  type BackgroundCommandHandle, type BackgroundCommandSnapshot, type TerminalSandboxConfig,
} from './terminal-execution.js';

// Published manage_process start acknowledgement window (not a process lifetime).
const DEFAULT_WAIT_MS = 400;
// Legacy manage_process.start schema (m1-coding-polish). Bounds acknowledgement only.
const MAX_WAIT_MS = 10_000;
const wakeSchema = {
  type: 'boolean',
  description: '后台收尾检查传 false，仅更新任务状态和日志。需根据结果继续时传 true。自动续跑中默认只在失败时唤醒；失败和显式续跑不按次数截断。',
} as const;
const waitMsSchema = {
  type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, default: DEFAULT_WAIT_MS,
  description: 'start 最多等待的毫秒数，进程关闭时提前返回',
} as const;
// Foreground run_command handoff window when no explicit timeoutMs is set
// (Antigravity-style sync-first with graceful async promotion: 10s default keeps fast commands
// synchronous in 1 turn while promoting long builds/tests cleanly to reactive background tasks).
const FOREGROUND_DEFAULT_WAIT_MS = (() => {
  const env = Number(process.env.O_AGENT_COMMAND_WAIT_MS);
  return Number.isSafeInteger(env) && env >= 0 ? env : 10_000;
})();

// Only the host that writes and reads back the artifact can confirm the final log status.
export function formatCommandLogStatus(text: string, saved: boolean, partial: boolean) {
  const status = !saved ? '日志未保存' : partial ? '已保存捕获部分' : '完整日志已保存';
  return text.replace(/(…\[已省略中段 \d+ 字符 \/ 约 \d+ 行，)完整日志待保存\]…/g, `$1${status}]…`);
}

function preview(text: string, limit: number) {
  if (text.length <= limit) return text;
  const marker = (chars: number, lines: number) =>
    `\n…[已省略中段 ${chars} 字符 / 约 ${lines} 行，完整日志待保存]…\n`;
  const available = Math.max(0, limit - marker(text.length, text.length).length);
  let head = Math.floor(available * 0.6);
  let end = text.length - (available - head);
  if (/[\uD800-\uDBFF]/.test(text.charAt(head - 1))) head--;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++;
  let lines = 0;
  for (let i = head; i < end; i++) if (text[i] === '\n') lines++;
  const omission = marker(end - head, Math.max(1, lines));
  if (omission.length > limit) return '…'.slice(0, limit);
  return text.slice(0, head) + omission + text.slice(end);
}

/**
 * Built-in Replaceable Substrate Plugin: `core:terminal`
 * Provides `run_command` + background process lifecycle with pluggable OS-level bwrap sandbox
 * (Fail-Closed capable) and automatic Scope disposer cleanup on unmount.
 */
export function createTerminalPlugin(getConfig?: () => TerminalSandboxConfig): KernelPlugin {
  const pluginId = 'core:terminal';
  return {
    id: pluginId,
    provides: ['terminal.executor'],
    name: '受控终端与后台进程',
    setup(kernel, scope) {
      const processes = new Map<string, BackgroundCommandHandle>();
      const port = () => kernel.getService<AsyncCommandAdoptionPort>('async.coordinator');
      const snapshot = (h: BackgroundCommandHandle): BackgroundCommandSnapshot => ({
        id: h.id, command: h.command, sandboxBackend: h.sandboxBackend, pid: h.pid, logRelPath: h.logRelPath,
        startedAt: h.startedAt, status: h.settled ? 'exited' : 'running', exitCode: h.settled?.exitCode ?? null,
        endedAt: h.settled?.endedAt, error: h.settled?.error,
      });
      const local = (owner: string, id: string) => {
        const h = processes.get(id);
        if (!h || h.sessionId !== owner) throw new Error('Unknown background process');
        return h;
      };
      scope.effect('kill-all-managed-processes', async () => {
        const results = await Promise.allSettled([...processes.values()].map(h => h.stop()));
        processes.clear();
        const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Process cleanup failed: ' + errors.join(', '));
      });

      const readCfg = (): TerminalSandboxConfig =>
        getConfig?.() ?? { sandboxMode: 'auto', networkIsolated: false, failClosed: false };

      const execute = createTerminalExecutor(readCfg);
      kernel.provideService(scope, 'terminal.executor', execute);
      type Ctx = Parameters<CapabilityHandler>[1];
      const launch = (ctx: Ctx, command: string, foreground: boolean, timeoutMs?: number) => {
        const id = newId('proc');
        return execute({
          id, sessionId: ctx.sessionId ?? ctx.taskId, workspaceDir: ctx.workspaceDir,
          command, logRelPath: '.o-artifacts/' + id + '.txt', signal: ctx.signal, timeoutMs,
          stdin: !foreground, previewChars: foreground ? inlineBudget(ctx) : undefined,
          onOutput: foreground ? ctx.onOutput : undefined,
        });
      };
      const adopt = async (
        cmd: Awaited<ReturnType<typeof execute>>,
        ctx: Ctx,
        isDaemon: boolean,
        notificationTimeoutSec?: number,
        wakeOnCompletion?: boolean,
      ) => {
        const h = cmd.handle;
        try {
          ctx.signal?.throwIfAborted();
          if (cmd.temporaryLog) throw new Error('Artifact directory unavailable. Capture retained at ' + cmd.temporaryLog);
          const coordinator = port();
          if (coordinator) {
            const entry = await coordinator.adoptCommand(h, { isDaemon, notificationTimeoutSec, wakeOnCompletion });
            return h.settled && entry.status === 'running' ? await coordinator.getCommand(h.sessionId, h.id) : entry;
          }
          processes.set(h.id, h);
          return snapshot(h);
        } catch (error) {
          await h.stop();
          throw new Error('Command adoption failed (' + h.logRelPath + '): ' + String(error), { cause: error });
        } finally {
          cmd.release();
        }
      };
      const get = async (owner: string, id: string) => processes.has(id) || !port()
        ? snapshot(local(owner, id)) : port()!.getCommand(owner, id);
      const stats = async (owner: string, entry: BackgroundCommandSnapshot, chars?: number) => {
        const { id, logRelPath, ...meta } = entry;
        const { output, totalBytes, truncated } = processes.has(id)
          ? await local(owner, id).readTail(chars ?? 0)
          : await port()!.readCommand(owner, id, chars ?? 0);
        return {
          ...meta, processId: id, taskId: id, logPath: logRelPath, totalBytes, bufferedBytes: totalBytes,
          closed: entry.status === 'exited', truncated: chars !== undefined && truncated,
          elapsedMs: Math.max(0, (entry.endedAt ? Date.parse(entry.endedAt) : Date.now()) - Date.parse(entry.startedAt)),
          ...(chars !== undefined ? { output } : {}),
        };
      };
      // 1. run_command
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.run_command',
          name: 'run_command',
          exposure: 'core',
          pluginId,
          effectClass: 'irreversible',
          description:
            '在工作区执行命令（同步优先、超时自动无缝转异步）。' +
            '快命令在等待窗口内同步完成直接返回；超过等待窗口（默认 10s，可用 waitMsBeforeAsync 或 waitMs 调整；已知长耗时命令可传 500 或 runInBackground=true；常驻开发服务器/监听进程传 isDaemon=true）时不会强杀，而是自动转入后台任务并返回 taskId/processId 与当前输出，结束后按 wakeOnCompletion 策略通知，禁止循环轮询或 sleep。长耗时有限任务建议传 notificationTimeoutSec 作为停滞提醒看门狗。' +
            '前台非零退出时，已识别的命令错误提供 recoveryHint，长日志提供 diagnosticSummary（退出码、日志路径、首条错误和末尾行）；显式传入 timeoutMs 超时时返回 timedOut 和 timeoutMs。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令字符串' },
              purpose: { type: 'string', enum: ['explore', 'verify'],
                description: '仅可选的只读信息探查标 explore。任务交付、修改和验证命令均按 verify 处理。' },
              wakeOnCompletion: wakeSchema,
              runInBackground: { type: 'boolean', description: '立即转后台运行并返回 taskId/processId' },
              isDaemon: { type: 'boolean', description: '是否为常驻后台服务（如 dev server / watcher），常驻服务不阻塞结束且正常退出时不触发唤醒' },
              timeoutMs: {
                type: 'integer',
                description:
                  '可选硬超时正整数毫秒（超时终止进程）；省略时不强杀，超时后自动转为后台进程' +
                  (readCfg().maxTimeoutMs ? '，策略上限 ' + readCfg().maxTimeoutMs : ''),
              },
              waitMsBeforeAsync: {
                type: 'integer',
                description: '可选同步等待毫秒数（>=0，默认 10000；超过后自动转后台）',
              },
              waitMs: {
                type: 'integer',
                description: 'waitMsBeforeAsync 的兼容别名（>=0，默认 10000）',
              },
              notificationTimeoutSec: {
                type: 'number',
                description: '可选看门狗秒数：转后台后超过该时长仍未结束时推送一条进度提醒（替代轮询；常驻 isDaemon 无需设置）',
              },
            },
            required: ['command'],
          },
          timeoutMs: readCfg().maxTimeoutMs,
        }),
        async (args, ctx) => {
          const command = String(args.command ?? '');
          if (!command.trim()) throw new Error('command 不能为空');
          const cfg = readCfg();
          const maximum = cfg.maxTimeoutMs ?? Infinity;
          const rawTimeout = args.timeoutMs ?? cfg.maxTimeoutMs;
          const timeout = rawTimeout === undefined ? undefined : Number(rawTimeout);
          if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > maximum))
            throw new Error('Timeout outside configured bounds');
          const rawWaitArg = args.waitMsBeforeAsync !== undefined ? args.waitMsBeforeAsync : args.waitMs;
          const rawWait = rawWaitArg === undefined ? undefined : Number(rawWaitArg);
          if (rawWait !== undefined && (!Number.isSafeInteger(rawWait) || rawWait < 0))
            throw new Error('waitMs must be an integer >= 0');
          const rawWatch = args.notificationTimeoutSec === undefined ? undefined : Number(args.notificationTimeoutSec);
          if (rawWatch !== undefined && (!Number.isFinite(rawWatch) || rawWatch < 0))
            throw new Error('notificationTimeoutSec must be a finite number >= 0');
          const immediate = args.runInBackground === true || args.isDaemon === true;
          const cmd = await launch(ctx, command, !immediate, timeout);
          const { handle } = cmd;
          const execSpec = { backend: handle.sandboxBackend };
          const done = immediate ? undefined : timeout === undefined && handle.sessionId
            ? await waitForCommand(handle, rawWait ?? FOREGROUND_DEFAULT_WAIT_MS) : await handle.completion;
          if (!done) {
            const preview = cmd.preview;
            const entry = await adopt(cmd, ctx, args.isDaemon === true, rawWatch, args.wakeOnCompletion as boolean | undefined);
            return {
              output: {
                ...await stats(handle.sessionId, entry), ...preview, backgrounded: true,
                platform: process.platform, handoffReason: immediate ? 'requested' : 'long_running',
                hint: entry.wakePolicy === 'notify' || args.isDaemon === true
                  ? '后台任务状态和日志可在任务列表查看，正常结束不唤醒。禁止轮询。'
                  : entry.wakePolicy === 'failure' ? '仅在失败时请求唤醒。不要轮询或再次派发相同验证。'
                  : '后台完成后请求唤醒。禁止轮询。',
              },
              summary: '后台命令 ' + entry.id + ' [' + entry.status + '] ' + command,
            };
          }
          ctx.signal?.throwIfAborted();
          if (done.error) throw new Error(done.error + ' (' + handle.logRelPath + ')');
          const { exitCode, timedOut } = done;
          const captureError = timedOut ? 'Process timed out' : undefined;
          const limit = Math.floor(inlineBudget(ctx) * 0.85);
          const streams = await cmd.foreground(limit);
          const recoveryHint = streams?.recoveryHint;
          const diagnostics = {
            ...(recoveryHint ? { recoveryHint } : {}),
            ...(streams && 'diagnosticSummary' in streams ? { diagnosticSummary: streams.diagnosticSummary } : {}),
          };
          const summary = (timedOut ? `命令超时 (${timeout}ms)` : exitCode === 0 ? '执行命令成功' : '命令退出码 ' + (exitCode ?? '未知')) +
            ' [' + execSpec.backend + ']：' + command + (recoveryHint ? '\n' + recoveryHint : '');
          if (!streams || !('stdout' in streams)) {
            const logPath = cmd.temporaryLog ?? handle.logRelPath;
            return {
              output: { ...diagnostics, exitCode, timedOut, truncated: true, logPath },
              summary: summary + '\n完整日志保存在 ' + logPath,
            };
          }
          const { stdout, stderr } = streams;
          const stdoutBytes = Buffer.byteLength(stdout);
          const stderrBytes = Buffer.byteLength(stderr);
          const half = Math.floor(limit / 2);
          const out = preview(stdout, limit - Math.min(stderr.length, half));
          const err = preview(stderr, limit - Math.min(stdout.length, half));
          const truncated = out !== stdout || err !== stderr || !!captureError;
          const meta = {
            command, sandboxBackend: execSpec.backend, platform: process.platform, exitCode,
            stdoutBytes, stderrBytes, totalBytes: stdoutBytes + stderrBytes, captureError,
            ...(timedOut && timeout !== undefined ? { timedOut, timeoutMs: timeout } : {}),
          };
          return {
            output: { ...diagnostics, ...meta, truncated, stdout: out, stderr: err },
            artifactOutput: truncated ? [
              '# Metadata', JSON.stringify(meta, null, 2), '# STDOUT', stdout, '# STDERR', stderr,
            ].join('\n') : undefined,
            summary,
          };
        },
      );

      const start: CapabilityHandler = async (args, ctx) => {
        const waitMs = args.waitMs ?? DEFAULT_WAIT_MS;
        if (typeof waitMs !== 'number' || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS) throw new Error('Invalid waitMs');
        const command = String(args.command ?? '');
        if (!command.trim()) throw new Error('command 不能为空');
        const cmd = await launch(ctx, command, false);
        const entry = await adopt(cmd, ctx, args.isDaemon === true, undefined, args.wakeOnCompletion as boolean | undefined);
        const owner = cmd.handle.sessionId;
        if (waitMs) await waitForCommand(cmd.handle, waitMs);
        const { output: initialOutput, ...meta } = await stats(owner, await get(owner, entry.id), inlineBudget(ctx));
        return { output: { ...meta, initialOutput }, summary: '后台进程 ' + entry.id };
      };
      const output: CapabilityHandler = async (args, ctx) => {
        const owner = ctx.sessionId ?? ctx.taskId;
        const entry = await get(owner, String(args.processId ?? ''));
        return {
          output: await stats(owner, entry, Number(args.tailChars ?? inlineBudget(ctx))),
          summary: '读取进程 ' + entry.id,
        };
      };
      const stop: CapabilityHandler = async (args, ctx) => {
        const id = String(args.processId ?? '');
        const owner = ctx.sessionId ?? ctx.taskId;
        if (processes.has(id) || !port()) await local(owner, id).stop();
        else await port()!.stopCommand(owner, id);
        const entry = await get(owner, id);
        return {
          output: { processId: id, taskId: id, stopped: entry.status === 'exited', exitCode: entry.exitCode },
          summary: '进程 ' + id + ' ' + entry.status,
        };
      };

      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.manage_process',
          name: 'manage_process',
          exposure: 'core',
          pluginId,
          effectClass: 'irreversible',
          description: '管理当前会话后台进程，完整日志写入 logPath，返回 totalBytes、truncated 和 closed。start 需 command，output/read/stop/input 需 processId (proc_* 或 atask_，input 写入支持 stdin 的进程)。start/output/list 返回 bufferedBytes 和 elapsedMs。',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['start', 'output', 'read', 'stop', 'list', 'input'] },
              input: { type: 'string' },
              isDaemon: { type: 'boolean' },
              wakeOnCompletion: wakeSchema,
              waitMs: waitMsSchema,
              command: { type: 'string' },
              processId: { type: 'string' },
              tailChars: { type: 'integer', description: '日志末尾字符数，默认按内联预算显示，完整输出见 logPath' },
            },
            required: ['action'],
            additionalProperties: false,
          },
        }),
        async (args, ctx) => {
          switch (args.action) {
            case 'start': return start(args, ctx);
            case 'input': {
              const id = String(args.processId ?? '');
              const owner = ctx.sessionId ?? ctx.taskId;
              const input = String(args.input ?? '');
              if (processes.has(id) || !port()) {
                const h = local(owner, id);
                if (!h.sendInput) throw new Error('Command stdin unavailable');
                await h.sendInput(input);
              } else await port()!.sendInput(owner, id, input);
              return { output: { processId: id, taskId: id, ok: true }, summary: '已发送输入 ' + id };
            }
            case 'read':
            case 'output': return output(args, ctx);
            case 'stop': return stop(args, ctx);
            case 'list': {
              const owner = ctx.sessionId ?? ctx.taskId;
              const entries = [...processes.values()].filter(h => h.sessionId === owner).map(snapshot);
              entries.push(...await port()?.listCommands(owner) ?? []);
              const items = await Promise.all(entries.map(entry => stats(owner, entry)));
              return { output: { processes: items }, summary: `当前会话有 ${items.length} 个后台进程记录` };
            }
            default: throw new Error('Unknown process action');
          }
        },
      );

      // Legacy contracts share the same handlers, ownership checks and process table.
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.start_background_command',
          name: 'start_background_command',
          exposure: 'deferred',
          pluginId,
          effectClass: 'irreversible',
          description:
            '在工作区启动一个后台长驻进程（如 dev server、监听脚本、长耗时训练），遵循当前终端沙箱策略，返回 processId 供后续读取日志或停止。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要后台启动的命令' },
              wakeOnCompletion: wakeSchema,
              waitMs: waitMsSchema,
            },
            required: ['command'],
          },
        }),
        start,
      );

      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.read_background_output',
          name: 'read_background_output',
          exposure: 'deferred',
          pluginId,
          effectClass: 'read_only',
          description: '读当前会话后台进程状态和日志。',
          inputSchema: {
            type: 'object',
            properties: {
              processId: { type: 'string' },
              tailChars: { type: 'integer', description: '默认按内联预算显示，完整输出见 logPath' },
            },
            required: ['processId'],
          },
        }),
        output,
      );

      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.stop_background_command',
          name: 'stop_background_command',
          exposure: 'deferred',
          pluginId,
          effectClass: 'idempotent',
          description: '停止一个运行中的后台进程。',
          inputSchema: {
            type: 'object',
            properties: {
              processId: { type: 'string', description: '后台进程 ID' },
            },
            required: ['processId'],
          },
        }),
        stop,
      );
    },
  };
}
