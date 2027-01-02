import { runContexts } from './meta-tools.js';
import { spawn, execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WorktreePool, type WorktreePoolService } from '@harness/code-intel';
import { buildSanitizedEnv, makeCoreContract, type CapabilityExecutionContext } from '@harness/kernel';
import { newId, type GitFileDiff, type WorktreeInfo } from '@harness/protocol';
import { runAgentRuntime, type RunAgentParams, type RuntimeStrategyRegistryPort } from '@harness/runtime';
import { evaluateToolApproval } from '../approval.js';
import type { TrackPluginExtensionContext } from './extensions/types.js';

const pluginId = 'core:worker-codex-cli';
const name = 'Codex CLI 外部编码工作节点';
const tool = 'delegate_codex_worker';
const strategyId = 'external-codex-cli';
const description = '从 HEAD 创建独立 Git 工作树，以 workspace-write 执行 Codex。共享已有 node_modules，默认保留工作树供审阅，不自动合并或推送。验收命令在工作树内以宿主权限执行。仅 CLI、报告、Git 复核和全部命令通过才成功，上游 Diff 不完整时返回 diffTruncated。';
const windows = process.platform === 'win32';
const efforts = ['low', 'medium', 'high', 'xhigh'];
const defaultModel = () => process.env.O_AGENT_CODEX_MODEL?.trim() || 'gpt-6.3-astra';
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function usable(file: string) {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    await fs.access(file, /\.[cm]?js$/i.test(file) ? constants.R_OK : constants.X_OK);
    return true;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

async function fromPath(names: string[]) {
  for (const part of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = part.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(dir)) continue;
    for (const entry of names) {
      const file = path.join(dir, entry);
      if (await usable(file)) return file;
    }
  }
}

export async function detectCodexBinary(): Promise<string | undefined> {
  const override = process.env.O_AGENT_CODEX_BIN?.trim();
  if (override && await usable(override)) return path.resolve(override);
  if (windows && process.env.LOCALAPPDATA) {
    const dir = path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    const versions = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'EACCES') return [];
      throw error;
    });
    for (const v of versions.sort((a, b) => b.name.localeCompare(a.name, 'en', { numeric: true }))) {
      const file = path.join(dir, v.name, 'codex.exe');
      if (v.isDirectory() && await usable(file)) return file;
    }
  }
  return fromPath(windows ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex', 'codex.exe', 'codex.cmd']);
}

type Program = { file: string; args: string[] };

// Resolve official npm shims without ever handing arguments to cmd.exe.
async function program(file: string, args: string[]): Promise<Program> {
  if (windows && /\.cmd$/i.test(file)) {
    const entry = path.basename(file).toLowerCase() === 'npm.cmd' ? 'npm/bin/npm-cli.js' : '@openai/codex/bin/codex.js';
    const dir = path.dirname(file);
    const script = path.basename(dir) === '.bin' ? path.join(dir, '..', entry) : path.join(dir, 'node_modules', entry);
    if (!await usable(script)) throw Error('无法安全解析 npm 启动器，请配置原生程序或 JS 入口 ' + file);
    file = script;
  }
  return /\.[cm]?js$/i.test(file) ? { file: process.execPath, args: [file, ...args] } : { file, args };
}

// One program per check. Quotes group arguments without shell expansion.
function parseCommand(command: string) {
  const words: string[] = [];
  const token = /\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"';&|<>$\x60]+))(?=\s|$)/gy;
  const text = command.trim();
  while (token.lastIndex < text.length) {
    const part = token.exec(text);
    if (!part) throw Error('验收命令仅支持单条命令和独立引号参数');
    words.push(part[1]?.replace(/\\(["\\])/g, '$1') ?? part[2] ?? part[3]);
  }
  const [bin, ...args] = words;
  if (!bin || !/^[a-zA-Z][\w+-]*$/.test(bin) || /[\r\n\0]/.test(text)) throw Error('验收命令必须使用程序名，禁止指定可执行路径');
  return { command, bin, args };
}

async function verifyProgram({ bin, args }: ReturnType<typeof parseCommand>) {
  if (bin === 'node') return { file: process.execPath, args };
  const file = await fromPath(windows ? [bin + '.exe', ...(bin === 'npm' ? ['npm.cmd'] : [])] : [bin]);
  if (!file) throw Error('找不到验收程序 ' + bin);
  return program(file, args);
}

async function terminate(pid: number) {
  if (windows) {
    const kill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await promisify(execFile)(kill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
  } else {
    process.kill(-pid, 'SIGKILL');
  }
}

type Exit = { exitCode: number | null; output: string; error?: string };

function execute({ file, args }: Program, cwd: string, signal: AbortSignal, stdin = ''): Promise<Exit> {
  signal.throwIfAborted();
  const env = buildSanitizedEnv();
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd, env, shell: false, detached: !windows, windowsHide: true });
    let output = '';
    let error: string | undefined;
    let stopping: Promise<void> | undefined;
    const abort = () => {
      if (!child.pid) return;
      stopping = terminate(child.pid).catch(err => {
        error = '进程树终止未确认 ' + errorText(err);
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      });
    };
    signal.addEventListener('abort', abort, { once: true });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
    }
    child.once('error', err => { error = err.message; });
    child.stdin.once('error', err => { error = err.message; });
    child.once('close', async (code, reason) => {
      signal.removeEventListener('abort', abort);
      await stopping;
      resolve({ exitCode: code, output, error: error ?? (reason ? 'signal ' + reason : undefined) });
    });
    child.stdin.end(stdin, 'utf8');
  });
}

async function readReport(file: string) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Codex 报告文件无效');
  const handle = await fs.open(file, 'r');
  try {
    const text = (await handle.readFile('utf8')).trim();
    if (!text) throw Error('Codex 最终报告为空');
    return text;
  } finally {
    await handle.close();
  }
}

function review(files: GitFileDiff[]) {
  let diff = '';
  let diffTruncated = false;
  for (const file of files) {
    diff += file.status + ' ' + file.relPath + (file.binary ? ' [binary]' : '') + '\n';
    for (const hunk of file.hunks) {
      diff += hunk.header + '\n';
      for (const line of hunk.lines) {
        diff += (line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' ') + line.content + '\n';
      }
    }
    diffTruncated ||= !!file.truncated;
  }
  return { changedFiles: files.map(f => f.relPath), diff, diffTruncated };
}

async function delegate(host: TrackPluginExtensionContext, pool: WorktreePoolService,
  args: Record<string, unknown>, ctx: CapabilityExecutionContext, stop: AbortSignal) {
  const errors: string[] = [];
  const checks: Array<Exit & { command: string }> = [];
  const timeout = args.timeoutMs === undefined ? undefined : AbortSignal.timeout(Number(args.timeoutMs));
  const signal = AbortSignal.any([stop, ...(timeout ? [timeout] : []), ...(ctx.signal ? [ctx.signal] : [])]);
  let tree: WorktreeInfo | undefined;
  let scratch: string | undefined;
  let codex: Exit | undefined;
  let report = '';
  let changes: ReturnType<typeof review> | undefined;
  let kept = false;
  try {
    signal.throwIfAborted();
    const model = String(args.model ?? defaultModel());
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*$/.test(model)) throw Error('无效的 Codex 模型名');
    const task = String(args.task);
    if (!task.trim()) throw Error('task 不能为空');
    const commands = ((args.verifyCommands ?? []) as string[]).map(parseCommand);
    const binary = await detectCodexBinary();
    if (!binary) throw Error('未找到 Codex CLI，请在服务端配置 O_AGENT_CODEX_BIN');
    // A compensatable tool can be auto-approved. Host commands still need command policy.
    const session = ctx.sessionId && host.store.getSession(ctx.sessionId);
    if (session) {
      for (const { command } of commands) {
        const policy = evaluateToolApproval(session.permissionProfile, 'run_command', { command }, 'BUILTIN',
          { workspaceDir: ctx.workspaceDir, vaultDir: host.dataDir, effect: 'irreversible', source: ctx.source });
        if (policy.decision === 'deny') throw Error(policy.reason);
        if (policy.decision === 'ask') {
          if (!host.approvalBroker) throw Error('宿主验收需要审批服务');
          const run = ctx.runId ? runContexts(host.kernel).find(ctx.runId, session.id) : undefined;
          const { approval, promise } = host.approvalBroker.request({
            sessionId: session.id, toolCallId: ctx.toolCallId, toolName: 'run_command',
            args: { command }, reason: 'Codex 工作树宿主验收 ' + policy.reason,
          }, signal);
          run?.emit({ type: 'approval_required', approval });
          const decision = await promise;
          if (decision === 'allow_auto') session.permissionProfile = host.store.allowWorkspaceAuto(session.id);
          run?.emit({ type: 'approval_resolved', approvalId: approval.id, decision, permissionProfile: session.permissionProfile });
          if (decision === 'deny') throw Error('宿主验收命令未获批准');
        }
      }
    }
    signal.throwIfAborted();
    tree = await pool.create({ workspaceDir: ctx.workspaceDir, label: name, baseRef: 'HEAD', ownerTaskId: ctx.taskId });
    const dir = tree.path;
    signal.throwIfAborted();
    const modules = path.resolve(ctx.workspaceDir, 'node_modules');
    const link = path.join(dir, 'node_modules');
    const deps = await fs.stat(modules).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (deps?.isDirectory()) await fs.symlink(modules, link, windows ? 'junction' : 'dir');
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'o-codex-'));
    const last = path.join(scratch, 'last.txt');
    const cli = await program(binary, ['exec', '-m', model, '-c', 'model_reasoning_effort="' + (args.effort ?? 'high') + '"',
      '-s', 'workspace-write', '-C', dir, '-o', last, '-']);
    codex = await execute(cli, dir, signal, task);
    if (codex.exitCode !== 0 || codex.error) errors.push('Codex CLI exitCode=' + codex.exitCode + ' ' + (codex.error ?? ''));
    signal.throwIfAborted();
    try { report = await readReport(last); }
    catch (err) { errors.push('读取 Codex 最终报告失败 ' + errorText(err)); }

    for (const check of commands) {
      signal.throwIfAborted();
      let result: Exit;
      try { result = await execute(await verifyProgram(check), dir, signal); }
      catch (err) { result = { exitCode: null, output: '', error: errorText(err) }; }
      checks.push({ command: check.command, ...result });
      if (result.exitCode !== 0 || result.error) {
        errors.push('验收失败 ' + check.command + ' exitCode=' + result.exitCode + ' ' + (result.error ?? ''));
      }
    }
    signal.throwIfAborted();
    // Checks can also write files. Review the final tree against its pinned base.
    const files = await pool.diff(dir);
    changes = review(files.filter(f => !deps?.isDirectory() || (f.relPath !== 'node_modules' && !f.relPath.startsWith('node_modules/'))));
    signal.throwIfAborted();
    kept = args.keepWorktree !== false;
  } catch (err) {
    errors.push(errorText(err));
  } finally {
    if (scratch) {
      try { await fs.rm(scratch, { recursive: true, force: true }); }
      catch (err) { errors.push('临时报告清理失败 ' + errorText(err)); }
    }
    if (tree && !kept) {
      try { await pool.remove(tree.path, true); }
      catch (err) { errors.push('工作树清理失败 ' + errorText(err)); }
    }
  }
  const interrupted = signal.aborted && timeout !== undefined && signal.reason === timeout.reason ? 'budget_exhausted' : 'cancelled';
  if (signal.aborted) errors.unshift(interrupted === 'budget_exhausted' ? 'Codex Worker 超时' : 'Codex Worker 已取消');
  const ok = errors.length === 0 && codex?.exitCode === 0 && checks.every(c => c.exitCode === 0);
  return {
    ok, status: ok ? 'completed' : signal.aborted ? interrupted : 'failed', error: errors.join('\n') || undefined,
    worktreePath: tree?.path, branchName: tree?.branch, baseSha: tree?.headSha, kept,
    codexExitCode: codex?.exitCode ?? null, codexOutput: codex?.output, report, ...changes, checks,
  };
}

type Result = Awaited<ReturnType<typeof delegate>>;

// Drive one real kernel dispatch through the standard runtime so leases, approval,
// verification, invocation history and terminal events retain their usual semantics.
function runExternal(params: RunAgentParams) {
  if (params.isWorkspaceLocal === false || params.excludeKernelTools?.has(tool)) throw Error('当前会话不允许本机 Codex Worker');
  const model = defaultModel();
  let dispatched = false;
  let result: Result | undefined;
  let failure = 'Codex Worker 未执行';
  return runAgentRuntime({
    ...params, runtimeStrategyId: strategyId, maxVerificationAttempts: 1,
    modelClient: {
      config: { ...params.modelClient.config, id: strategyId, name, model },
      async complete(request) {
        const base = { model, latencyMs: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 } };
        if (!dispatched) {
          if (!request.tools?.some(t => t.name === tool)) throw Error('Codex Worker 工具不可用');
          dispatched = true;
          return { ...base, content: '', finishReason: 'tool_calls',
            toolCalls: [{ id: newId('call'), name: tool, arguments: { task: params.userPrompt, model } }] };
        }
        const content = result?.ok
          ? [result.report, '工作树 ' + result.worktreePath, '分支 ' + result.branchName,
            '变更文件 ' + (result.changedFiles?.join(', ') || '无'), result.diff].join('\n')
          : failure;
        return { ...base, content, finishReason: 'stop', toolCalls: [] };
      },
    },
    async toolExecutor(call, ctx) {
      const execution = params.toolExecutor ? await params.toolExecutor(call, ctx) : await ctx.invokeKernel(call.name, call.arguments);
      result = execution.output as Result;
      if (result?.ok !== true) throw Error(result?.error || 'Codex Worker 执行失败');
      return execution;
    },
    emit(event) {
      if (event.type === 'tool_result' && event.invocation.status !== 'done') {
        failure = event.invocation.error ?? failure;
        result = undefined;
      }
      params.emit?.(event);
    },
    additionalChecks: paths => [...(params.additionalChecks?.(paths) ?? []), {
      id: strategyId, kind: 'custom', name,
      run: async () => ({ passed: result?.ok === true, summary: result?.ok ? 'Codex CLI 退出并已复核工作树' : failure }),
    }],
  });
}

export function registerCodexWorkerPlugin(host: TrackPluginExtensionContext) {
  host.pluginCenter.registerSpec({
    id: pluginId, name, description, category: 'runtime', defaultEnabled: false, tools: [tool],
    factory: () => ({
      id: pluginId, name,
      setup(kernel, scope) {
        const stop = new AbortController();
        const running = new Set<Promise<Result>>();
        scope.beforeDispose(async () => {
          stop.abort();
          await Promise.allSettled(running);
        });
        const properties = {
          task: { type: 'string', description: '完整任务和验收标准，通过 UTF-8 stdin 传入' },
          model: { type: 'string', description: '默认 O_AGENT_CODEX_MODEL 或 gpt-6.3-astra' },
          effort: { type: 'string', enum: efforts, description: '推理强度，默认 high' },
          verifyCommands: { type: 'array', items: { type: 'string' },
            description: '宿主验收命令，如 npm run typecheck。使用程序名，可用引号包裹参数，不支持 shell 语法。' },
          timeoutMs: { type: 'integer', minimum: 1, description: '可选总超时毫秒；省略时不设默认超时（跟随任务取消）' },
          keepWorktree: { type: 'boolean', description: '默认 true，false 将清理工作树并丢弃未提交更改' },
        } as const;
        const contract = makeCoreContract({
          id: 'core.' + tool, name: tool, pluginId, description, effectClass: 'compensatable',
          inputSchema: { type: 'object', properties, required: ['task'], additionalProperties: false },
        });
        kernel.registerScopedCapability(scope, contract, async (args, ctx) => {
          const pool = kernel.getService<WorktreePoolService>('git.worktrees') ?? new WorktreePool(host.store.git);
          const pending = delegate(host, pool, args, ctx, stop.signal);
          running.add(pending);
          try {
            const output = await pending;
            return { output, summary: output.ok ? 'Codex 工作树复核通过 ' + output.worktreePath : output.error };
          } finally { running.delete(pending); }
        });
        // The server registry binds the registration to the current plugin scope.
        kernel.services.require<RuntimeStrategyRegistryPort>('runtime.registry').register({
          descriptor: { id: strategyId, name, description, capabilities: { externalWorker: true, streaming: false } },
          run: runExternal,
        });
      },
    }),
  });
}
