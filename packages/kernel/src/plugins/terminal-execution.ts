import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, promises as fs, createReadStream, createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import os from 'node:os';
import { finished } from 'node:stream/promises';
import { buildWindowsShellCommand, commandRecoveryHint, createCommandOutputDecoder, normalizeExitCode } from '../windows-command.js';
import { constants } from 'node:buffer';
import { scheduleDeadline } from '../deadline.js';
import { killProcessTree } from '../process-tree.js';
import { safeResolve, safeResolveReal } from './shared.js';

// Login profiles can replace the inherited PATH, including CI toolchain directories.
const posixShell = () => existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

export type TerminalSandboxMode = 'auto' | 'bwrap' | 'host';

export interface TerminalSandboxConfig {
  maxTimeoutMs?: number;
  sandboxMode: TerminalSandboxMode;
  networkIsolated: boolean;
  failClosed: boolean;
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

const bwrapProbes = new Map<string, boolean>();

export function detectBwrapAvailable(forceRefresh = false, networkIsolated = false): boolean {
  if (process.platform !== 'linux') return false;
  const key = JSON.stringify([process.env.PATH, process.env.HARNESS_BWRAP_EMPTY_PROC === '1', networkIsolated]);
  if (forceRefresh) bwrapProbes.clear();
  const cached = bwrapProbes.get(key);
  if (cached !== undefined) return cached;
  // AppArmor can allow --version while denying namespace setup. Exercise the
  // actual mounts and namespaces without exposing a writable host workspace.
  const args = bwrapRuntimeArgs(networkIsolated);
  try {
    execFileSync('bwrap', [...args, '--chdir', '/', '--', '/bin/true'], {
      env: buildSanitizedEnv(), stdio: 'ignore',
    });
  } catch {
    bwrapProbes.set(key, false);
    return false;
  }
  bwrapProbes.set(key, true);
  return true;
}

/**
 * Builds strict Linux bubblewrap (bwrap) confinement arguments:
 * - Read-only OS runtime trees (/usr, /bin, /sbin, /lib, /lib64, /etc)
 * - Fresh private /tmp tmpfs
 * - Read-write bind ONLY for the active session workspaceDir
 * - Isolated PID namespace + automatic child cleanup (--die-with-parent)
 * - Optional full network isolation (--unshare-net)
 */
function bwrapRuntimeArgs(networkIsolated: boolean): string[] {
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
  return args;
}

export function buildBwrapArgs(command: string, workspaceDir: string, networkIsolated: boolean, cwd = workspaceDir): string[] {
  return [...bwrapRuntimeArgs(networkIsolated), '--bind', workspaceDir, workspaceDir, '--chdir', cwd, '--', posixShell(), '-c', command];
}

export function terminalIsolation(cfg: TerminalSandboxConfig) {
  const isolated = cfg.sandboxMode !== 'host' && detectBwrapAvailable(false, cfg.networkIsolated);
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
  cfg: TerminalSandboxConfig, cwd: string,
): { file: string; args: string[]; backend: 'bwrap' | 'host' } {
  const bwrapOk = cfg.sandboxMode !== 'host' && detectBwrapAvailable(false, cfg.networkIsolated);
  if (cfg.sandboxMode === 'bwrap') {
    if (!bwrapOk) {
      throw new Error(
        'SANDBOX_UNAVAILABLE: 当前已要求使用 Linux bubblewrap (bwrap) OS 级沙箱，但本机未检测到 bwrap（已按 Fail-Closed 策略拒绝降级裸跑）',
      );
    }
    return {
      file: 'bwrap',
      args: buildBwrapArgs(command, workspaceDir, cfg.networkIsolated, cwd),
      backend: 'bwrap',
    };
  }
  if (cfg.sandboxMode === 'auto') {
    if (bwrapOk) {
      return {
        file: 'bwrap',
        args: buildBwrapArgs(command, workspaceDir, cfg.networkIsolated, cwd),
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
      ...buildWindowsShellCommand(command),
      backend: 'host',
    };
  }
  return {
    file: posixShell(),
    args: ['-c', command],
    backend: 'host',
  };
}


export interface CommandCompletion {
  exitCode: number | null;
  error?: string;
  timedOut: boolean;
  endedAt: string;
}
export interface CommandTail {
  output: string;
  totalBytes: number;
  truncated: boolean;
}
export interface BackgroundCommandSnapshot {
  wakePolicy?: 'wake' | 'notify' | 'failure';
  id: string;
  command: string;
  pid?: number;
  sandboxBackend?: 'host' | 'bwrap';
  logRelPath: string;
  startedAt: string;
  endedAt?: string;
  status: 'running' | 'exited';
  exitCode: number | null;
  error?: string;
}
export interface BackgroundCommandHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly branchId?: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid?: number;
  readonly sandboxBackend: 'host' | 'bwrap';
  readonly logRelPath: string;
  readonly startedAt: string;
  readonly supportsStdin: boolean;
  readonly completion: Promise<CommandCompletion>;
  readonly settled?: CommandCompletion;
  readTail(chars: number): Promise<CommandTail>;
  stop(): Promise<CommandCompletion>;
  sendInput?(input: string): Promise<void>;
}
export interface AsyncCommandAdoptionPort {
  adoptCommand(handle: BackgroundCommandHandle, options: {
    isDaemon: boolean; notificationTimeoutSec?: number; wakeOnCompletion?: boolean;
  }): Promise<BackgroundCommandSnapshot>;
  listCommands(sessionId: string): Promise<BackgroundCommandSnapshot[]>;
  getCommand(sessionId: string, id: string): Promise<BackgroundCommandSnapshot>;
  readCommand(sessionId: string, id: string, chars: number): Promise<CommandTail>;
  stopCommand(sessionId: string, id: string): Promise<BackgroundCommandSnapshot>;
  sendInput(sessionId: string, id: string, input: string): Promise<{ ok: boolean }>;
}

export async function readCommandTail(root: string, logPath: string, chars: number): Promise<CommandTail> {
  if (!Number.isSafeInteger(chars) || chars < 0) throw new RangeError('Invalid tailChars');
  const file = await fs.open(await safeResolveReal(root, logPath), 'r');
  try {
    const { size } = await file.stat();
    // UTF-8 requires at most four bytes per scalar. Only decode the requested suffix.
    const start = Math.max(0, size - chars * 4);
    let text = '';
    if (start < size) {
      for await (const chunk of file.createReadStream({ start, end: size - 1, autoClose: false, encoding: 'utf8' }))
        text += chunk;
    }
    const output = text.slice(-chars).replace(/^[\uDC00-\uDFFF]/, '');
    return { output, totalBytes: size, truncated: start > 0 || output.length < text.length };
  } finally {
    await file.close();
  }
}

export async function waitForCommand(handle: BackgroundCommandHandle, ms: number) {
  if (!ms || handle.settled) return handle.settled;
  let cancel!: () => void;
  const deadline = new Promise<undefined>(resolve => {
    cancel = scheduleDeadline(ms, () => resolve(undefined), true);
  });
  try {
    return await Promise.race([handle.completion, deadline]);
  } finally {
    cancel();
  }
}

interface Launch {
  id: string;
  sessionId: string;
  branchId?: string;
  workspaceDir: string;
  command: string;
  cwd?: string;
  logRelPath: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  stdin: boolean;
  onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
  previewChars?: number;
}
export type TerminalExecutor = ReturnType<typeof createTerminalExecutor>;

function failureDiagnostics(command: string, exitCode: number, artifactPath: string, room: number) {
  // Three nonempty footer lines keep cause, location and final status readable together.
  // Share the existing inline metadata allowance with one additional first-error line.
  const footerLines = 3;
  const width = Math.max(1, Math.floor(room / (footerLines + 1)));
  const tail: string[] = [];
  let firstError: string | undefined;
  let recoveryHint: string | undefined;
  function excerpt(line: string, index: number) {
    if (line.length <= width) return line;
    const start = Math.max(0, Math.min(index, line.length - width));
    return (start ? '…' : '') + line.slice(start, start + width).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '') +
      (start + width < line.length ? '…' : '');
  }
  return {
    add(line: string) {
      if (!line.trim()) return;
      recoveryHint ??= commandRecoveryHint(command, line);
      if (!firstError) {
        const index = line.search(/\b(?:\w*error|fail(?:ed|ure)?|\w*exception)\b/i);
        if (index >= 0) firstError = excerpt(line, index);
      }
      if (tail.length === footerLines) tail.shift();
      tail.push(excerpt(line, line.length));
    },
    result() {
      return {
        ...(recoveryHint ? { recoveryHint } : {}),
        diagnosticSummary: { exitCode, artifactPath, firstError, tail },
      };
    },
  };
}

export function createTerminalExecutor(readCfg: () => TerminalSandboxConfig) {
  return async (params: Launch) => {
    const { command, logRelPath, signal } = params;
    signal?.throwIfAborted();
    const root = await fs.realpath(params.workspaceDir);
    const cwd = await fs.realpath(await safeResolveReal(root, params.cwd || '.'));
    const cfg = readCfg();
    const spec = resolveTerminalExecution(command, root, cfg, cwd);
    const timeout = params.timeoutMs ?? cfg.maxTimeoutMs;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > (cfg.maxTimeoutMs ?? Infinity)))
      throw new RangeError('Timeout outside configured bounds');
    let log: string;
    let created: string | undefined;
    let temporaryLog: string | undefined;
    try {
      log = await safeResolveReal(root, logRelPath);
      created = await fs.mkdir(path.dirname(log), { recursive: true });
    } catch (error) {
      // A file at .o-artifacts can fail realpath on POSIX or mkdir on Windows.
      // Verify the parent independently before allowing foreground-only capture.
      const code = (error as NodeJS.ErrnoException).code;
      if (params.previewChars === undefined || (code !== 'ENOTDIR' && code !== 'EEXIST')) throw error;
      const safeLog = safeResolve(root, logRelPath);
      const parent = await safeResolveReal(root, path.dirname(safeLog));
      if (!(await fs.stat(parent)).isFile()) throw error;
      created = await fs.mkdtemp(path.join(os.tmpdir(), 'o-command-'));
      temporaryLog = path.join(created, path.basename(safeLog));
      log = temporaryLog;
    }
    signal?.throwIfAborted();
    const writer = createWriteStream(log, { flags: 'wx', mode: 0o600 });
    await once(writer, 'open');
    const startedAt = new Date().toISOString();
    let child: ChildProcess;
    try {
      signal?.throwIfAborted();
      child = spawn(spec.file, spec.args, {
        cwd, env: buildSanitizedEnv(), windowsHide: true, detached: process.platform !== 'win32',
        stdio: [params.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      writer.end();
      await finished(writer);
      throw error;
    }
    const spawned = once(child, 'spawn');
    let failure: Error | undefined;
    let timedOut = false;
    let killing: Promise<void> | undefined;
    let settled: CommandCompletion | undefined;
    let pipesClosed = false;
    const terminate = () => {
      if (pipesClosed) return Promise.resolve();
      killing ??= killProcessTree(child, Date.parse(startedAt)).catch(error => {
        killing = undefined;
        throw error;
      });
      return killing;
    };
    const abort = () => { void terminate().catch(error => { failure = error; }); };
    const fail = (error: Error) => { failure = error; abort(); };
    const flushed = finished(writer).catch(fail);
    child.on('error', fail);
    child.stdin?.on('error', error => { failure = error; });
    const cancel = timeout === undefined ? undefined : scheduleDeadline(timeout, () => {
      timedOut = true;
      abort();
    });
    signal?.addEventListener('abort', abort, { once: true });
    // Keep only stream boundaries for reconstructing the legacy foreground artifact.
    // The log itself is written once, in observed pipe order, even across adoption.
    const runs: { stream: 'stdout' | 'stderr'; end: number }[] = [];
    let bytes = 0;
    let preview = { stdout: '', stderr: '' };
    const release = () => {
      signal?.removeEventListener('abort', abort);
      params.onOutput = undefined;
      params.previewChars = undefined;
      runs.length = 0;
      preview = { stdout: '', stderr: '' };
    };
    for (const stream of ['stdout', 'stderr'] as const) {
      const pipe = child[stream]!;
      const decoder = createCommandOutputDecoder();
      pipe.on('error', fail);
      const capture = (text: string, raw?: Buffer) => {
        if (writer.destroyed) return;
        // Preserve POSIX raw logs. Windows logs and foreground offsets use UTF-8.
        const chunk = process.platform === 'win32' ? Buffer.from(text) : raw;
        if (chunk?.length) {
          if (!writer.write(chunk)) {
            pipe.pause();
            writer.once('drain', () => pipe.resume());
          }
          bytes += chunk.length;
          if (params.previewChars !== undefined) {
            const last = runs.at(-1);
            if (last?.stream === stream) last.end = bytes;
            else runs.push({ stream, end: bytes });
          }
        }
        if (params.previewChars !== undefined && text) {
          if (params.previewChars) preview[stream] = (preview[stream] + text).slice(-params.previewChars);
          try { params.onOutput?.(stream, text); } catch (err) { fail(err as Error); }
        }
      };
      pipe.on('data', (chunk: Buffer) => capture(decoder.write(chunk), chunk));
      writer.once('error', () => pipe.resume());
      pipe.once('end', () => capture(decoder.end()));
    }
    const closed = new Promise<number | null>(resolve => child.once('close', code => {
      pipesClosed = true;
      cancel?.();
      signal?.removeEventListener('abort', abort);
      writer.end();
      resolve(normalizeExitCode(code));
    }));
    const completion = closed.then(async exitCode => {
      await flushed;
      await killing?.catch(error => { failure = error; });
      settled = { exitCode, timedOut, error: failure?.message, endedAt: new Date().toISOString() };
      return settled;
    });
    const handle: BackgroundCommandHandle = {
      id: params.id, sessionId: params.sessionId, branchId: params.branchId, command, cwd,
      pid: child.pid, startedAt, sandboxBackend: spec.backend, logRelPath, completion,
      get settled() { return settled; },
      supportsStdin: !!child.stdin,
      readTail: chars => readCommandTail(root, logRelPath, chars),
      async stop() {
        if (!settled) await terminate();
        return completion;
      },
      async sendInput(input) {
        if (!child.stdin?.writable) throw new Error('Command stdin unavailable');
        await new Promise<void>((resolve, reject) => child.stdin!.write(input, err => err ? reject(err) : resolve()));
      },
    };
    try {
      await spawned;
      signal?.throwIfAborted();
    } catch (error) {
      await handle.stop();
      throw error;
    }
    return {
      handle, release, temporaryLog,
      get preview() { return preview; },
      async foreground(previewLimit?: number) {
        const capture = temporaryLog ?? await safeResolveReal(root, logRelPath);
        if (capture !== log) throw new Error('Command log path changed');
        const code = settled?.exitCode;
        const diagnostics = code && !settled?.timedOut && previewLimit !== undefined
          ? failureDiagnostics(command, code, temporaryLog ?? logRelPath, (params.previewChars ?? previewLimit) - previewLimit)
          : undefined;
        // A JS artifact string cannot exceed V8's physical string limit.
        if (bytes + JSON.stringify(command).length >= constants.MAX_STRING_LENGTH) {
          if (!diagnostics) return;
          const input = createReadStream(capture, { encoding: 'utf8' });
          const lines = createInterface({ input, crlfDelay: Infinity });
          for await (const line of lines) diagnostics.add(line);
          if (input.bytesRead !== bytes) throw new Error('Command log changed during capture');
          return diagnostics.result();
        }
        const data = await fs.readFile(capture);
        if (data.length !== bytes) throw new Error('Command log changed during capture');
        const parts = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
        let start = 0;
        for (const run of runs) {
          parts[run.stream].push(data.subarray(start, run.end));
          start = run.end;
        }
        const stdout = Buffer.concat(parts.stdout).toString();
        const stderr = Buffer.concat(parts.stderr).toString();
        // Retain the verified interleaved log for failed previews. The runtime
        // assigns its separate, stream-labelled artifact path only after dispatch.
        if (diagnostics && previewLimit !== undefined && stdout.length + stderr.length > previewLimit) {
          for (const [line] of data.toString().matchAll(/[^\r\n]+/g)) diagnostics.add(line);
          return { stdout, stderr, ...diagnostics.result() };
        }
        await fs.unlink(capture);
        if (created) {
          try { await fs.rmdir(created); } catch (error) {
            if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          }
        }
        const recoveryHint = code && !settled?.timedOut
          ? commandRecoveryHint(command, stderr) ?? commandRecoveryHint(command, stdout) : undefined;
        return { stdout, stderr, ...(recoveryHint ? { recoveryHint } : {}) };
      },
    };
  };
}
