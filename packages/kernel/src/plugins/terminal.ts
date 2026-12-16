import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { newId } from '@harness/protocol';
import type { KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

const execFileAsync = promisify(execFile);

export type TerminalSandboxMode = 'auto' | 'bwrap' | 'host';

export interface TerminalSandboxConfig {
  sandboxMode: TerminalSandboxMode;
  networkIsolated: boolean;
  failClosed: boolean;
}

interface ManagedBgProcess {
  id: string;
  command: string;
  cwd: string;
  sandboxBackend: 'bwrap' | 'host';
  child: ChildProcess;
  outputBuffer: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
}

const MAX_BUFFER_CHARS = 32_768;

const SENSITIVE_ENV_RE = /(HARNESS_AUTH_TOKEN|HARNESS_MASTER_SECRET|_API_KEY$|_SECRET$|_TOKEN$|PASSWORD$)/i;

export function buildSanitizedEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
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
    '--proc',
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

      scope.effect('kill-all-managed-processes', () => {
        for (const p of processes.values()) {
          if (p.status === 'running') {
            killProcessTree(p.child);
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
          pluginId,
          effectClass: 'idempotent',
          description:
            '在当前工作区目录中执行前台终端命令（Linux 下支持 bubblewrap OS 级文件系统/网络隔离沙箱）。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要执行的命令字符串' },
              timeoutMs: { type: 'integer', description: '超时时间（毫秒），默认 20000，最大 60000' },
            },
            required: ['command'],
          },
          timeoutMs: 60000,
        }),
        async (args, ctx) => {
          const command = String(args.command ?? '').trim();
          if (!command) throw new Error('command 不能为空');
          const timeout = Math.min(Math.max(Number(args.timeoutMs ?? 20000), 1000), 60000);
          const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, readCfg());

          try {
            const { stdout, stderr } = await execFileAsync(execSpec.file, execSpec.args, {
              cwd: ctx.workspaceDir,
              env: buildSanitizedEnv(),
              timeout,
              maxBuffer: 1024 * 1024,
            });
            return {
              output: {
                command,
                sandboxBackend: execSpec.backend,
                exitCode: 0,
                stdout: stdout.slice(0, 16384),
                stderr: stderr.slice(0, 8192),
              },
              summary: `执行命令成功 [${execSpec.backend}]：${command.slice(0, 56)}`,
            };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
            return {
              output: {
                command,
                sandboxBackend: execSpec.backend,
                exitCode: typeof e.code === 'number' ? e.code : 1,
                stdout: String(e.stdout ?? '').slice(0, 12000),
                stderr: String(e.stderr ?? e.message ?? '').slice(0, 8192),
              },
              summary: `命令退出码 ${e.code ?? 1} [${execSpec.backend}]：${command.slice(0, 56)}`,
            };
          }
        },
      );

      // 2. start_background_command
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.start_background_command',
          name: 'start_background_command',
          pluginId,
          effectClass: 'irreversible',
          description:
            '在工作区启动一个后台长驻进程（如 dev server、监听脚本、长耗时训练），遵循当前终端沙箱策略，返回 processId 供后续读取日志或停止。',
          inputSchema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: '要后台启动的命令' },
            },
            required: ['command'],
          },
        }),
        async (args, ctx) => {
          const command = String(args.command ?? '').trim();
          if (!command) throw new Error('command 不能为空');
          if (processes.size >= 8) {
            for (const [k, v] of processes.entries()) {
              if (v.status === 'exited') processes.delete(k);
            }
            if (processes.size >= 8) {
              throw new Error('当前后台进程数已达上限（8 个），请先停止不需要的进程');
            }
          }

          const execSpec = resolveTerminalExecution(command, ctx.workspaceDir, readCfg());
          const child = spawn(execSpec.file, execSpec.args, {
            cwd: ctx.workspaceDir,
            env: buildSanitizedEnv(),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
          const id = newId('proc');
          const entry: ManagedBgProcess = {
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
          const appendChunk = (chunk: Buffer) => {
            entry.outputBuffer += chunk.toString('utf8');
            if (entry.outputBuffer.length > MAX_BUFFER_CHARS) {
              entry.outputBuffer = entry.outputBuffer.slice(-MAX_BUFFER_CHARS);
            }
          };
          child.stdout?.on('data', appendChunk);
          child.stderr?.on('data', appendChunk);
          child.on('error', (err) => {
            entry.status = 'exited';
            entry.exitCode = 1;
            entry.outputBuffer += `\n[spawn error] ${err.message}`;
          });
          child.on('exit', (code) => {
            entry.status = 'exited';
            entry.exitCode = code ?? 0;
          });
          processes.set(id, entry);

          await new Promise((r) => setTimeout(r, 400));

          return {
            output: {
              processId: id,
              pid: child.pid ?? null,
              sandboxBackend: execSpec.backend,
              status: entry.status,
              exitCode: entry.exitCode,
              initialOutput: entry.outputBuffer.slice(-4096),
            },
            summary: `已启动后台进程 ${id} [${execSpec.backend}]：${command.slice(0, 48)}`,
          };
        },
      );

      // 3. read_background_output
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.read_background_output',
          name: 'read_background_output',
          pluginId,
          effectClass: 'read_only',
          description: '查看由 start_background_command 启动的后台进程状态与最新输出日志。',
          inputSchema: {
            type: 'object',
            properties: {
              processId: { type: 'string', description: '后台进程 ID' },
              tailChars: { type: 'integer', description: '返回末尾字符数，默认 6000' },
            },
            required: ['processId'],
          },
        }),
        async (args) => {
          const id = String(args.processId ?? '');
          const entry = processes.get(id);
          if (!entry) throw new Error(`后台进程不存在: ${id}`);
          const tail = Math.min(Math.max(Number(args.tailChars ?? 6000), 200), MAX_BUFFER_CHARS);
          return {
            output: {
              processId: entry.id,
              command: entry.command,
              sandboxBackend: entry.sandboxBackend,
              status: entry.status,
              exitCode: entry.exitCode,
              output: entry.outputBuffer.slice(-tail),
            },
            summary: `读取进程 ${id} 日志（状态：${entry.status}）`,
          };
        },
      );

      // 4. stop_background_command
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.stop_background_command',
          name: 'stop_background_command',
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
        async (args) => {
          const id = String(args.processId ?? '');
          const entry = processes.get(id);
          if (!entry) throw new Error(`后台进程不存在: ${id}`);
          if (entry.status === 'running') {
            killProcessTree(entry.child);
            entry.status = 'exited';
          }
          return {
            output: { processId: id, stopped: true, exitCode: entry.exitCode },
            summary: `已停止后台进程 ${id}`,
          };
        },
      );
    },
  };
}
