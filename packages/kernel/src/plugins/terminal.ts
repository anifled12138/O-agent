import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { constants } from 'node:buffer';
import { scheduleDeadline } from '../deadline.js';
import { killProcessTree } from '../process-tree.js';
import { newId } from '@harness/protocol';
import type { CapabilityHandler, KernelPlugin } from '../microkernel.js';
import { makeCoreContract, inlineBudget, safeResolveReal } from './shared.js';

const posixShell = () => existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

export type TerminalSandboxMode = 'auto' | 'bwrap' | 'host';

export interface TerminalSandboxConfig {
  maxTimeoutMs?: number;
  sandboxMode: TerminalSandboxMode;
  networkIsolated: boolean;
  failClosed: boolean;
}

interface ManagedBgProcess {
  owner: string;
  id: string;
  command: string;
  cwd: string;
  sandboxBackend: 'bwrap' | 'host';
  child: ChildProcess;
  logPath: string;
  closed: boolean;
  completion: Promise<void>;
  error?: Error;
  status: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
  endedAt?: number;
}

// Published manage_process start acknowledgement window (not a process lifetime).
const DEFAULT_WAIT_MS = 400;
const MAX_WAIT_MS = 10_000;
const waitMsSchema = {
  type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, default: DEFAULT_WAIT_MS,
  description: 'start 最多等待的毫秒数，进程关闭时提前返回',
} as const;
// Foreground run_command handoff windows when no explicit timeoutMs is set:
// instead of killing a still-running build or dev server, promote it to manage_process.
const FOREGROUND_IDLE_HANDOFF_MS = 30_000;
const FOREGROUND_MAX_WAIT_MS = 60_000;

async function processStats(entry: ManagedBgProcess, tail?: number) {
  const file = await fs.open(await safeResolveReal(entry.cwd, entry.logPath), 'r');
  try {
    const { size } = await file.stat();
    let text = '';
    if (tail && size) {
      // UTF-8 needs at most four bytes per code point. Drop a partial leading scalar.
      const start = Math.max(0, size - tail * 4);
      for await (const chunk of file.createReadStream({ start, end: size - 1, autoClose: false, encoding: 'utf8' })) {
        text += chunk;
      }
      text = text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
    }
    return {
      logPath: entry.logPath, totalBytes: size, bufferedBytes: size, closed: entry.closed,
      truncated: tail !== undefined && Buffer.byteLength(text) < size, error: entry.error?.message,
      elapsedMs: Math.max(0, (entry.endedAt ?? Date.now()) - Date.parse(entry.startedAt)),
      ...(tail !== undefined ? { output: text } : {}),
    };
  } finally {
    await file.close();
  }
}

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

const SENSITIVE_ENV_RE =
  /(^NODE_OPTIONS$|^NODE_PATH$|^BASH_ENV$|^ENV$|^LD_PRELOAD$|^DYLD_|^O_AGENT_CAS_DIR$|API_?KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL|PRIVATE_KEY|ACCESS_KEY)/i;

export function buildSanitizedEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

async function stopAndWait(entry: ManagedBgProcess) {
  if (!entry.closed) await killProcessTree(entry.child);
  await entry.completion;
  if (entry.error) throw entry.error;
}

let cachedBwrapAvailable: boolean | null = null;

export function detectBwrapAvailable(forceRefresh = false): boolean {
  if (process.platform !== 'linux') return false;
  if (!forceRefresh && cachedBwrapAvailable !== null) return cachedBwrapAvailable;
  try {
    execFileSync('bwrap', ['--version'], { stdio: 'ignore' });
    cachedBwrapAvailable = true;
  } catch {
    cachedBwrapAvailable = false;
  }
  return cachedBwrapAvailable;
}

/**
 * Builds strict Linux bubblewrap (bwrap) confinement arguments:
 * - Read-only OS runtime trees (/usr, /bin, /sbin, /lib, /lib64, /etc)
 * - Fresh private /tmp tmpfs
 * - Read-write bind ONLY for the active session workspaceDir
 * - Isolated PID namespace + automatic child cleanup (--die-with-parent)
 * - Optional full network isolation (--unshare-net)
 */
export function buildBwrapArgs(command: string, workspaceDir: string, networkIsolated: boolean): string[] {
  const args: string[] = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--new-session',
    '--clearenv',
    '--setenv',
    'PATH',
    process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    '--setenv',
    'HOME',
    '/tmp',
    '--setenv',
    'LANG',
    process.env.LANG || 'C.UTF-8',
    '--setenv',
    'TERM',
    'xterm-256color',
    // Docker masks parts of procfs. A nested proc mount can fail with EPERM.
    // Keep the private PID namespace and never bind the parent process table.
    process.env.HARNESS_BWRAP_EMPTY_PROC === '1' ? '--dir' : '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ];
  for (const sysDir of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/usr/local']) {
    if (existsSync(sysDir)) {
      args.push('--ro-bind', sysDir, sysDir);
    }
  }
  if (networkIsolated) {
    args.push('--unshare-net');
  }
  args.push('--bind', workspaceDir, workspaceDir, '--chdir', workspaceDir, '--', posixShell(), '-lc', command);
  return args;
}

export function terminalIsolation(cfg: TerminalSandboxConfig) {
  const available = detectBwrapAvailable();
  const isolated = cfg.sandboxMode !== 'host' && available;
  const blocked = !isolated && (cfg.sandboxMode === 'bwrap' || cfg.networkIsolated || cfg.failClosed);
  return {
    platform: process.platform,
    backend: blocked ? 'unavailable' : isolated ? 'bwrap' : 'host',
    networkIsolated: isolated && cfg.networkIsolated,
  };
}

function resolveTerminalExecution(
  command: string,
  workspaceDir: string,
  cfg: TerminalSandboxConfig,
): { file: string; args: string[]; backend: 'bwrap' | 'host' } {
  const bwrapOk = detectBwrapAvailable();
  if (cfg.sandboxMode === 'bwrap') {
    if (!bwrapOk) {
      throw new Error(
        'SANDBOX_UNAVAILABLE: 当前已要求使用 Linux bubblewrap (bwrap) OS 级沙箱，但本机未检测到 bwrap（已按 Fail-Closed 策略拒绝降级裸跑）',
      );
    }
    return {
      file: 'bwrap',
      args: buildBwrapArgs(command, workspaceDir, cfg.networkIsolated),
      backend: 'bwrap',
    };
  }
  if (cfg.sandboxMode === 'auto') {
    if (bwrapOk) {
      return {
        file: 'bwrap',
        args: buildBwrapArgs(command, workspaceDir, cfg.networkIsolated),
        backend: 'bwrap',
      };
    }
    if (cfg.failClosed) {
      throw new Error(
        'SANDBOX_UNAVAILABLE: 已开启 Fail-Closed 严格隔离模式且当前系统不支持 bwrap 沙箱，已拒绝执行命令',
      );
    }
  }
  if (cfg.networkIsolated || cfg.failClosed)
    throw new Error('SANDBOX_UNAVAILABLE: requested isolation requires bwrap');
  // Host shell execution
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ' + command],
      backend: 'host',
    };
  }
  return {
    file: posixShell(),
    args: ['-lc', command],
    backend: 'host',
  };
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
    name: '受控终端与后台进程',
    setup(kernel, scope) {
      const processes = new Map<string, ManagedBgProcess>();

      scope.effect('kill-all-managed-processes', async () => {
        const results = await Promise.allSettled([...processes.values()].map(stopAndWait));
        processes.clear();
        const errors = results.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Process cleanup failed: ' + errors.join(', '));
      });

      const readCfg = (): TerminalSandboxConfig =>
        getConfig?.() ?? { sandboxMode: 'auto', networkIsolated: false, failClosed: false };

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
            '在工作区执行命令。实时流式输出，长日志返回首尾预览和 truncated，完整标准输出和错误按多行纯文本交给运行时保存。未传 timeoutMs 时不会强杀长耗时或常驻进程：超过前台等待窗口（默认 60s 或连续 30s 无输出，可用 waitMs 调整）时自动转入后台 manage_process 并返回 processId 与当前输出；显式传入 timeoutMs 超时时返回 timedOut 和 timeoutMs。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令字符串' },
              timeoutMs: {
                type: 'integer',
                description:
                  '可选硬超时正整数毫秒（超时终止进程）；省略时不强杀，超时后自动转为后台进程' +
                  (readCfg().maxTimeoutMs ? '，策略上限 ' + readCfg().maxTimeoutMs : ''),
              },
              waitMs: {
                type: 'integer',
                description: '可选前台等待毫秒数（>=100，默认 60000，无输出静默 30000）；未传 timeoutMs 且超时仍在运行时自动转后台',
              },
            },
            required: ['command'],
          },
          timeoutMs: readCfg().maxTimeoutMs,
        }),
        async (args, ctx) => {
          const command = String(args.command ?? '').trim();
          if (!command) throw new Error('command 不能为空');
          const cfg = readCfg();
          const maximum = cfg.maxTimeoutMs ?? Infinity;
          const rawTimeout = args.timeoutMs ?? cfg.maxTimeoutMs;
          const timeout = rawTimeout === undefined ? undefined : Number(rawTimeout);
          if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > maximum))
            throw new Error('Timeout outside configured bounds');
          const rawWait = args.waitMs === undefined ? undefined : Number(args.waitMs);
          if (rawWait !== undefined && (!Number.isSafeInteger(rawWait) || rawWait < 100))
            throw new Error('waitMs must be an integer >= 100');
          const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, cfg);
          const result = (exitCode: number | null, stdout: string, stderr: string, captureError?: string, timedOut = false) => {
            const stdoutBytes = Buffer.byteLength(stdout);
            const stderrBytes = Buffer.byteLength(stderr);
            const limit = Math.floor(inlineBudget(ctx) * 0.85);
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
              output: { ...meta, truncated, stdout: out, stderr: err },
              artifactOutput: truncated ? [
                '# Metadata', JSON.stringify(meta, null, 2), '# STDOUT', stdout, '# STDERR', stderr,
              ].join('\n') : undefined,
              summary: (timedOut ? `命令超时 (${timeout}ms)` : exitCode === 0 ? '执行命令成功' : '命令退出码 ' + (exitCode ?? '未知')) +
                ' [' + execSpec.backend + ']：' + command,
            };
          };

          ctx.signal?.throwIfAborted();
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o-command-'));
          let retain = false;
          const startedAtMs = Date.now();
          const startedAtIso = new Date(startedAtMs).toISOString();
          try {
            ctx.signal?.throwIfAborted();
            const child = spawn(execSpec.file, execSpec.args, {
              cwd: ctx.workspaceDir, env: buildSanitizedEnv(), windowsHide: true,
              stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
            });
            let timedOut = false;
            let failure: Error | undefined;
            let killing: Promise<void> | undefined;
            let exited = false;
            let promoted = false;
            let handoffReason: 'idle_no_output' | 'long_running' | undefined;
            const stop = () => {
              killing ??= killProcessTree(child).catch(err => { failure = err; });
            };
            const cancelDeadline = timeout === undefined ? () => {} : scheduleDeadline(timeout, () => { timedOut = true; stop(); });
            ctx.signal?.addEventListener('abort', stop, { once: true });

            const owner = ctx.sessionId ?? ctx.taskId;
            const canAutoBackground = timeout === undefined && Boolean(owner);
            const totalWaitMs = rawWait ?? FOREGROUND_MAX_WAIT_MS;
            const idleWaitMs = Math.min(FOREGROUND_IDLE_HANDOFF_MS, totalWaitMs);
            let totalTimer: NodeJS.Timeout | undefined;
            let idleTimer: NodeJS.Timeout | undefined;
            let triggerHandoff!: (reason: 'idle_no_output' | 'long_running') => void;
            const handoffSignal = new Promise<'idle_no_output' | 'long_running'>(resolve => {
              triggerHandoff = resolve;
            });
            const clearHandoffTimers = () => {
              if (totalTimer) { clearTimeout(totalTimer); totalTimer = undefined; }
              if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
            };
            const armIdle = () => {
              if (!canAutoBackground || exited || promoted) return;
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                if (!exited && !promoted) triggerHandoff('idle_no_output');
              }, idleWaitMs);
              idleTimer.unref();
            };
            if (canAutoBackground) {
              totalTimer = setTimeout(() => {
                if (!exited && !promoted) triggerHandoff('long_running');
              }, totalWaitMs);
              totalTimer.unref();
              armIdle();
            }

            let resolveClose!: (code: number | null) => void;
            const closed = new Promise<number | null>(resolve => { resolveClose = resolve; });
            child.once('error', err => { failure = err; });
            child.once('close', code => {
              exited = true;
              cancelDeadline();
              clearHandoffTimers();
              ctx.signal?.removeEventListener('abort', stop);
              resolveClose(code);
            });

            const streams = ['stdout', 'stderr'] as const;
            const logs = streams.map(stream => path.join(dir, stream + '.txt'));
            const writers = logs.map(file => createWriteStream(file, { mode: 0o600, flags: 'wx' }));
            const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
            let bgWriter: ReturnType<typeof createWriteStream> | undefined;
            const streamEnded = streams.map((stream, i) => new Promise<void>(resolve => {
              const readable = child[stream];
              const onData = (chunk: Buffer) => {
                if (!promoted) {
                  armIdle();
                  ctx.onOutput?.(stream, decoders[i].write(chunk));
                  writers[i].write(chunk);
                } else if (bgWriter && !bgWriter.destroyed && !bgWriter.writableEnded) {
                  bgWriter.write(chunk);
                }
              };
              const onEnd = () => {
                if (!promoted) {
                  const tail = decoders[i].end();
                  if (tail) ctx.onOutput?.(stream, tail);
                  writers[i].end(() => resolve());
                } else {
                  resolve();
                }
              };
              readable.on('data', onData);
              readable.once('end', onEnd);
              readable.once('error', err => {
                if (!promoted) { failure = err; stop(); }
                resolve();
              });
            }));

            const race = canAutoBackground
              ? await Promise.race([
                  closed.then(code => ({ kind: 'closed' as const, code })),
                  handoffSignal.then(reason => ({ kind: 'handoff' as const, reason })),
                ])
              : { kind: 'closed' as const, code: await closed };

            if (race.kind === 'handoff' && !exited && owner) {
              promoted = true;
              handoffReason = race.reason;
              clearHandoffTimers();
              ctx.signal?.removeEventListener('abort', stop);

              // Pause live pipes briefly while flushing foreground buffers into the durable background log
              // so zero bytes are lost or reordered across the handoff boundary.
              child.stdout.pause();
              child.stderr.pause();
              await Promise.all(writers.map(w => new Promise<void>(resolve => w.end(() => resolve()))));

              const procId = newId('proc');
              const logPath = '.o-artifacts/' + procId + '.txt';
              const absLog = await safeResolveReal(ctx.workspaceDir, logPath);
              await fs.mkdir(path.dirname(absLog), { recursive: true });
              const [prevOut, prevErr] = await Promise.all(logs.map(file => fs.readFile(file, 'utf8').catch(() => '')));
              const initialCombined = [prevOut, prevErr].filter(Boolean).join(prevOut && prevErr && !prevOut.endsWith('\n') ? '\n' : '');
              await fs.writeFile(absLog, initialCombined, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
              bgWriter = createWriteStream(absLog, { flags: 'a', mode: 0o600 });

              const entry: ManagedBgProcess = {
                owner,
                id: procId,
                command,
                cwd: ctx.workspaceDir,
                sandboxBackend: execSpec.backend,
                child,
                logPath,
                closed: false,
                status: 'running',
                exitCode: null,
                startedAt: startedAtIso,
                completion: closed.then(async code => {
                  await Promise.all(streamEnded);
                  await new Promise<void>(resolve => bgWriter!.end(() => resolve()));
                  entry.closed = true;
                  entry.status = 'exited';
                  entry.exitCode = code;
                  entry.endedAt = Date.now();
                }),
              };
              child.on('error', err => { entry.error = err; });
              processes.set(procId, entry);
              child.stdout.resume();
              child.stderr.resume();

              const limit = Math.floor(inlineBudget(ctx) * 0.85);
              const half = Math.floor(limit / 2);
              const outPreview = preview(prevOut, limit - Math.min(prevErr.length, half));
              const errPreview = preview(prevErr, limit - Math.min(prevOut.length, half));
              return {
                output: {
                  backgrounded: true,
                  processId: procId,
                  pid: child.pid ?? null,
                  command,
                  sandboxBackend: execSpec.backend,
                  platform: process.platform,
                  status: 'running',
                  exitCode: null,
                  logPath,
                  elapsedMs: Date.now() - startedAtMs,
                  handoffReason,
                  stdout: outPreview,
                  stderr: errPreview,
                  hint: `命令仍在运行，已自动转入后台进程 ${procId}（未终止）。请用 manage_process({ action: 'output', processId: '${procId}' }) 查看进展，或用 manage_process({ action: 'stop', processId: '${procId}' }) 停止。`,
                },
                summary: `命令仍在运行，已自动转入后台进程 ${procId} [${execSpec.backend}]：${command}`,
              };
            }

            const exitCode = race.kind === 'closed' ? race.code : await closed;
            await Promise.all([...streamEnded, killing]);
            ctx.signal?.throwIfAborted();
            if (failure) throw failure;
            const [out, err] = await Promise.all(logs.map(file => fs.stat(file)));
            // artifactOutput is a JS string. Keep both original streams on disk
            // if combining them would exceed V8's physical string size.
            if (out.size + err.size + JSON.stringify(command).length >= constants.MAX_STRING_LENGTH) {
              retain = true;
              return { output: { exitCode, timedOut, truncated: true, stdoutPath: logs[0], stderrPath: logs[1],
                totalBytes: out.size + err.size }, summary: '完整日志保存在 ' + dir };
            }
            return result(exitCode, await fs.readFile(logs[0], 'utf8'), await fs.readFile(logs[1], 'utf8'),
              timedOut ? 'Process timed out' : undefined, timedOut);
          } finally {
            if (!retain) await fs.rm(dir, { recursive: true, force: true });
          }
        },
      );

      const start: CapabilityHandler = async (args, ctx) => {
        const waitMs = args.waitMs === undefined ? DEFAULT_WAIT_MS : args.waitMs;
        if (typeof waitMs !== 'number' || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_WAIT_MS)
          throw new Error(`waitMs must be an integer from 0 to ${MAX_WAIT_MS}`);
        const command = String(args.command ?? '').trim();
        if (!command) throw new Error('command 不能为空');
        const owner = ctx.sessionId ?? ctx.taskId;
        if (!owner) throw new Error('Missing session');
        const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, readCfg());
        const id = newId('proc');
        const logPath = '.o-artifacts/' + id + '.txt';
        const log = await safeResolveReal(ctx.workspaceDir, logPath);
        // Only create the log directory. A missing working directory must fail
        // before spawning, just as it does for a foreground command.
        const logDir = path.dirname(log);
        try {
          await fs.mkdir(logDir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await fs.lstat(logDir)).isDirectory()) throw error;
        }
        const file = await fs.open(log, 'wx', 0o600);
        // Both descriptors share one file offset. The OS provides backpressure
        // and keeps draining output even when nobody is polling the process.
        let child: ChildProcess;
        try {
          child = spawn(execSpec.file, execSpec.args, {
            cwd: ctx.workspaceDir, env: buildSanitizedEnv(),
            stdio: ['ignore', file.fd, file.fd], windowsHide: true, detached: process.platform !== 'win32',
          });
        } catch (err) {
          await file.close();
          throw err;
        }
        const entry: ManagedBgProcess = {
          owner, id, command, cwd: ctx.workspaceDir, sandboxBackend: execSpec.backend, child, logPath,
          closed: false, status: 'running', exitCode: null, startedAt: new Date().toISOString(),
          completion: new Promise<void>(resolve => child.once('close', () => {
            entry.closed = true;
            entry.endedAt = Date.now();
            entry.status = 'exited';
            resolve();
          })),
        };
        child.on('error', err => { entry.error = err; });
        child.on('exit', code => {
          entry.status = 'exited';
          entry.exitCode = code;
        });
        processes.set(id, entry);

        try {
          await Promise.all([once(child, 'spawn'), file.close()]);
        } catch (error) {
          await stopAndWait(entry).catch(err => { entry.error = err; });
          processes.delete(id);
          throw error;
        }
        if (waitMs && !entry.closed) await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            child.off('close', finish);
            resolve();
          };
          const timer = setTimeout(finish, waitMs);
          child.once('close', finish);
        });

        const { output: initialOutput, ...stats } = await processStats(entry, inlineBudget(ctx));
        return {
          output: {
            processId: id,
            pid: child.pid ?? null,
            sandboxBackend: execSpec.backend,
            status: entry.status,
            exitCode: entry.exitCode,
            initialOutput, ...stats,
          },
          summary: `已启动后台进程 ${id} [${execSpec.backend}]：${command}`,
        };
      };

      const output: CapabilityHandler = async (args, ctx) => {
        const id = String(args.processId ?? '');
        const entry = processes.get(id);
        if (!entry || entry.owner !== (ctx.sessionId ?? ctx.taskId))
          throw new Error('Unknown background process');
        const tail = Number(args.tailChars ?? inlineBudget(ctx));
        if (!Number.isSafeInteger(tail) || tail < 0) throw new Error('Invalid tailChars');
        return {
          output: {
            processId: entry.id,
            command: entry.command,
            sandboxBackend: entry.sandboxBackend,
            status: entry.status,
            exitCode: entry.exitCode,
            ...await processStats(entry, tail),
          },
          summary: `读取进程 ${id} 日志（状态：${entry.status}）`,
        };
      };

      const stop: CapabilityHandler = async (args, ctx) => {
        const id = String(args.processId ?? '');
        const entry = processes.get(id);
        if (!entry || entry.owner !== (ctx.sessionId ?? ctx.taskId))
          throw new Error('Unknown background process');
        await stopAndWait(entry);
        return {
          output: { processId: id, stopped: true, exitCode: entry.exitCode },
          summary: `已停止后台进程 ${id}`,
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
          description: '管理当前会话后台进程，完整日志写入 logPath，返回 totalBytes、truncated 和 closed。start 需 command，output/stop 需 processId。start/output/list 返回 bufferedBytes 和 elapsedMs。',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['start', 'output', 'stop', 'list'] },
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
            case 'output': return output(args, ctx);
            case 'stop': return stop(args, ctx);
            case 'list': {
              const owner = ctx.sessionId ?? ctx.taskId;
              const items = await Promise.all([...processes.values()]
                .filter(p => p.owner === owner)
                .map(async p => ({
                  processId: p.id, command: p.command, status: p.status, exitCode: p.exitCode,
                  startedAt: p.startedAt, sandboxBackend: p.sandboxBackend, ...await processStats(p),
                })));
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
