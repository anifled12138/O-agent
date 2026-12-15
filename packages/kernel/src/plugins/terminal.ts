import { exec, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { newId } from '@harness/protocol';
import type { KernelPlugin } from '../microkernel.js';
import { makeCoreContract } from './shared.js';

const execAsync = promisify(exec);

interface ManagedBgProcess {
  id: string;
  command: string;
  cwd: string;
  child: ChildProcess;
  outputBuffer: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
}

const MAX_BUFFER_CHARS = 32_768;

/**
 * Built-in Replaceable Substrate Plugin: `core:terminal`
 * Provides `run_command` + background process lifecycle (`start_background_command`,
 * `read_background_output`, `stop_background_command`), with automatic Scope cleanup on unmount.
 */
export function createTerminalPlugin(): KernelPlugin {
  const pluginId = 'core:terminal';
  return {
    id: pluginId,
    name: '受控终端与后台进程',
    setup(kernel, scope) {
      const processes = new Map<string, ManagedBgProcess>();

      // Cordis-style spatio-temporal cleanup: killing all managed processes when plugin unmounts!
      scope.effect('kill-all-managed-processes', () => {
        for (const p of processes.values()) {
          if (p.status === 'running') {
            try {
              p.child.kill();
            } catch {
              // ignore
            }
          }
        }
        processes.clear();
      });

      // 1. run_command (foreground command with timeout)
      kernel.registerScopedCapability(
        scope,
        makeCoreContract({
          id: 'core.run_command',
          name: 'run_command',
          pluginId,
          effectClass: 'idempotent',
          description: '在当前工作区目录中执行前台终端命令（用于运行脚本、测试、构建或查看系统状态）。',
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
          try {
            const { stdout, stderr } = await execAsync(command, {
              cwd: ctx.workspaceDir,
              timeout,
              maxBuffer: 1024 * 1024,
              shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
            });
            return {
              output: {
                command,
                exitCode: 0,
                stdout: stdout.slice(0, 16384),
                stderr: stderr.slice(0, 8192),
              },
              summary: `执行命令成功：${command.slice(0, 60)}`,
            };
          } catch (err) {
            const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
            return {
              output: {
                command,
                exitCode: typeof e.code === 'number' ? e.code : 1,
                stdout: String(e.stdout ?? '').slice(0, 12000),
                stderr: String(e.stderr ?? e.message ?? '').slice(0, 8192),
              },
              summary: `命令退出码 ${e.code ?? 1}：${command.slice(0, 60)}`,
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
          description: '在工作区启动一个后台长驻进程（如 dev server、监听脚本、长耗时训练），返回 processId 供后续读取日志或停止。',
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
            // Prune exited processes first
            for (const [k, v] of processes.entries()) {
              if (v.status === 'exited') processes.delete(k);
            }
            if (processes.size >= 8) {
              throw new Error('当前后台进程数已达上限（8 个），请先停止不需要的进程');
            }
          }

          const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash';
          const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', command] : ['-c', command];
          const child = spawn(shell, shellArgs, { cwd: ctx.workspaceDir, stdio: ['ignore', 'pipe', 'pipe'] });
          const id = newId('proc');
          const entry: ManagedBgProcess = {
            id,
            command,
            cwd: ctx.workspaceDir,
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
          child.on('exit', (code) => {
            entry.status = 'exited';
            entry.exitCode = code ?? 0;
          });
          processes.set(id, entry);

          // Wait briefly to capture initial startup banner or immediate crash
          await new Promise((r) => setTimeout(r, 400));

          return {
            output: {
              processId: id,
              pid: child.pid ?? null,
              status: entry.status,
              exitCode: entry.exitCode,
              initialOutput: entry.outputBuffer.slice(-4096),
            },
            summary: `已启动后台进程 ${id}：${command.slice(0, 50)}`,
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
            try {
              entry.child.kill();
            } catch {
              // ignore
            }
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
