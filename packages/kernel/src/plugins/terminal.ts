import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { newId } from '@harness/protocol';
import type { CapabilityHandler, KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

const execFileAsync = promisify(execFile);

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
  outputBuffer: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
  endedAt?: number;
}

const DEFAULT_WAIT_MS = 400;
const MAX_WAIT_MS = 10_000;
const waitMsSchema = {
  type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, default: DEFAULT_WAIT_MS,
  description: 'start 最多等待的毫秒数，进程关闭时提前返回',
} as const;
const MAX_BUFFER_CHARS = 32_768;
const DEFAULT_TIMEOUT_MS = 120_000;

function processStats(entry: ManagedBgProcess) {
  return {
    bufferedBytes: Buffer.byteLength(entry.outputBuffer),
    elapsedMs: Math.max(0, (entry.endedAt ?? Date.now()) - Date.parse(entry.startedAt)),
  };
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

async function stopAndWait(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Process termination not confirmed')), 5000);
    child.once('close', () => {
      clearTimeout(timeout);
      resolve();
    });
    killProcessTree(child);
  });
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(pid), '/t', '/f'], () => {});
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

let cachedBwrapAvailable: boolean | null = null;

export function detectBwrapAvailable(forceRefresh = false): boolean {
  if (process.platform !== 'linux') return false;
  if (!forceRefresh && cachedBwrapAvailable !== null) return cachedBwrapAvailable;
  try {
    execFileSync('bwrap', ['--version'], { stdio: 'ignore', timeout: 2000 });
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
  args.push('--bind', workspaceDir, workspaceDir, '--chdir', workspaceDir, '--', '/bin/bash', '-lc', command);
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
      args: ['-NoProfile', '-Command', command],
      backend: 'host',
    };
  }
  return {
    file: '/bin/bash',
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
        for (const p of processes.values()) {
          if (p.status === 'running') {
            await stopAndWait(p.child);
          }
        }
        processes.clear();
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
            '在工作区执行命令。实时输出最多 32 KiB，长日志返回首尾、省略量及 truncated，另存捕获日志。超时返回 timedOut 和 timeoutMs。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令字符串' },
              timeoutMs: {
                type: 'integer',
                description:
                  '最少 1000 ms，默认 ' + Math.min(DEFAULT_TIMEOUT_MS, readCfg().maxTimeoutMs ?? 600000) +
                  '，上限 ' + (readCfg().maxTimeoutMs ?? 600000),
              },
            },
            required: ['command'],
          },
          timeoutMs: readCfg().maxTimeoutMs ?? 600000,
        }),
        async (args, ctx) => {
          const command = String(args.command ?? '').trim();
          if (!command) throw new Error('command 不能为空');
          const cfg = readCfg();
          const maximum = cfg.maxTimeoutMs ?? 600000;
          const timeout = Number(args.timeoutMs ?? Math.min(DEFAULT_TIMEOUT_MS, maximum));
          if (!Number.isInteger(timeout) || timeout < 1000 || timeout > maximum || timeout > 2147483647)
            throw new Error('Timeout outside configured bounds');
          const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, cfg);
          const result = (exitCode: number | null, stdout: string, stderr: string, captureError?: string, timedOut = false) => {
            const stdoutBytes = Buffer.byteLength(stdout);
            const stderrBytes = Buffer.byteLength(stderr);
            const limit = Math.floor((ctx.maxInlineChars ?? 16_384) * 0.85);
            const half = Math.floor(limit / 2);
            const out = preview(stdout, limit - Math.min(stderr.length, half));
            const err = preview(stderr, limit - Math.min(stdout.length, half));
            const truncated = out !== stdout || err !== stderr || !!captureError;
            const meta = {
              command, sandboxBackend: execSpec.backend, platform: process.platform, exitCode,
              stdoutBytes, stderrBytes, totalBytes: stdoutBytes + stderrBytes, captureError,
              ...(timedOut ? { timedOut, timeoutMs: timeout } : {}),
            };
            return {
              output: { ...meta, truncated, stdout: out, stderr: err },
              artifactOutput: truncated ? JSON.stringify({ ...meta, stdout, stderr }) : undefined,
              summary: (timedOut ? `命令超时 (${timeout}ms)` : exitCode === 0 ? '执行命令成功' : '命令退出码 ' + (exitCode ?? '未知')) +
                ' [' + execSpec.backend + ']：' + command.slice(0, 56),
            };
          };

          const started = performance.now();
          try {
            const pending = execFileAsync(execSpec.file, execSpec.args, {
              cwd: ctx.workspaceDir,
              env: buildSanitizedEnv(),
              signal: ctx.signal,
              windowsHide: true,
              timeout,
              maxBuffer: 4 * 1024 * 1024,
            });
            for (const stream of ['stdout', 'stderr'] as const) {
              pending.child[stream]?.setEncoding('utf8').on('data', (chunk) => ctx.onOutput?.(stream, chunk));
            }
            const { stdout, stderr } = await pending;
            return result(0, stdout, stderr);
          } catch (err) {
            ctx.signal?.throwIfAborted();
            const e = err as { code?: number | string; killed?: boolean; signal?: string;
              stdout?: string; stderr?: string; message?: string };
            const timedOut = e.code === 'ETIMEDOUT' || (e.killed && (e.signal === 'SIGTERM' || e.signal === 'SIGKILL')) ||
              (typeof e.code !== 'number' && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
                performance.now() - started >= timeout);
            const exitCode = typeof e.code === 'number' ? e.code : null;
            return result(exitCode, e.stdout ?? '', e.stderr ?? '', exitCode === null ? e.message : undefined, timedOut);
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
        const owned = [...processes.entries()].filter(([, p]) => p.owner === owner);
        if (owned.length >= 8) {
          for (const [k, v] of owned) if (v.status === 'exited') processes.delete(k);
          if (owned.every(([, v]) => v.status === 'running'))
            throw new Error('Session process limit reached');
        }

        const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, readCfg());
        const child = spawn(execSpec.file, execSpec.args, {
          cwd: ctx.workspaceDir,
          env: buildSanitizedEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
        });
        const id = newId('proc');
        const entry: ManagedBgProcess = {
          owner,
          id,
          command,
          cwd: ctx.workspaceDir,
          sandboxBackend: execSpec.backend,
          child,
          outputBuffer: '',
          status: 'running',
          exitCode: null,
          startedAt: new Date().toISOString(),
        };
        const appendChunk = (chunk: string) => {
          entry.outputBuffer += chunk;
          if (entry.outputBuffer.length > MAX_BUFFER_CHARS) {
            entry.outputBuffer = entry.outputBuffer.slice(-MAX_BUFFER_CHARS);
          }
        };
        child.stdout?.setEncoding('utf8').on('data', appendChunk);
        child.stderr?.setEncoding('utf8').on('data', appendChunk);
        child.on('error', (err) => {
          entry.endedAt = Date.now();
          entry.status = 'exited';
          entry.exitCode = 1;
          entry.outputBuffer += `\n[spawn error] ${err.message}`;
        });
        child.on('exit', (code) => {
          entry.endedAt = Date.now();
          entry.status = 'exited';
          entry.exitCode = code;
        });
        processes.set(id, entry);

        try {
          await once(child, 'spawn');
        } catch (error) {
          processes.delete(id);
          throw error;
        }
        if (waitMs) await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            child.off('close', finish);
            resolve();
          };
          const timer = setTimeout(finish, waitMs);
          child.once('close', finish);
        });

        return {
          output: {
            processId: id,
            pid: child.pid ?? null,
            sandboxBackend: execSpec.backend,
            status: entry.status,
            exitCode: entry.exitCode,
            initialOutput: entry.outputBuffer.slice(-4096),
            ...processStats(entry),
          },
          summary: `已启动后台进程 ${id} [${execSpec.backend}]：${command.slice(0, 48)}`,
        };
      };

      const output: CapabilityHandler = async (args, ctx) => {
        const id = String(args.processId ?? '');
        const entry = processes.get(id);
        if (!entry || entry.owner !== (ctx.sessionId ?? ctx.taskId))
          throw new Error('Unknown background process');
        const tail = Math.min(Math.max(Number(args.tailChars ?? 6000), 200), MAX_BUFFER_CHARS);
        return {
          output: {
            processId: entry.id,
            command: entry.command,
            sandboxBackend: entry.sandboxBackend,
            status: entry.status,
            exitCode: entry.exitCode,
            output: entry.outputBuffer.slice(-tail),
            ...processStats(entry),
          },
          summary: `读取进程 ${id} 日志（状态：${entry.status}）`,
        };
      };

      const stop: CapabilityHandler = async (args, ctx) => {
        const id = String(args.processId ?? '');
        const entry = processes.get(id);
        if (!entry || entry.owner !== (ctx.sessionId ?? ctx.taskId))
          throw new Error('Unknown background process');
        if (entry.status === 'running') {
          await stopAndWait(entry.child);
          entry.status = 'exited';
        }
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
          description: '管理当前会话后台进程（最多 8 个）。start 需 command，output/stop 需 processId。start/output/list 返回 bufferedBytes 和 elapsedMs。',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['start', 'output', 'stop', 'list'] },
              waitMs: waitMsSchema,
              command: { type: 'string' },
              processId: { type: 'string' },
              tailChars: { type: 'integer', description: '日志末尾字符数，默认 6000，范围 200–32768' },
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
              const items = [...processes.values()]
                .filter(p => p.owner === owner)
                .map(p => ({
                  processId: p.id, command: p.command, status: p.status, exitCode: p.exitCode,
                  startedAt: p.startedAt, sandboxBackend: p.sandboxBackend, ...processStats(p),
                }));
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
              tailChars: { type: 'integer', description: '默认 6000，范围 200–32768' },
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
