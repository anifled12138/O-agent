import { sha256Hex } from '@harness/protocol';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { buildSanitizedEnv, buildWindowsShellCommand, createCommandOutputDecoder, normalizeExitCode, safeResolveReal } from '@harness/kernel';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { resolveConsumerFile, runConsumerAcceptanceChecks, type DeliveryEvidence } from './consumer-verifier.js';
import {
  newId,
  type RunArtifactRecord,
  type RuntimeFailureClass,
  type VerificationCheckResult,
  type VerificationReport,
} from '@harness/protocol';



/**
 * Classifies tool errors into actionable categories so the runtime and model
 * can distinguish parameter mistakes, permission blocks, transient faults, and conflicts.
 */
export function classifyToolFailure(errorMsg: string, _toolName?: string): RuntimeFailureClass {
  const lower = errorMsg.toLowerCase();
  if (lower.includes('ambiguous edit')) return 'conflict';
  if (
    /json 解析失败|invalid json|schema validation|expected object|is required|不能为空|无效的/.test(lower)
  ) {
    return 'invalid_args';
  }
  if (
    /用户拒绝|brokerdenied|permission|unauthorized|forbidden|安全拦截|越界被拒绝|sandbox_unavailable/.test(
      lower,
    )
  ) {
    return 'permission_denied';
  }
  if (/context[_ ](?:length|overflow)|maximum context|too many tokens|context window|prompt is too long|exceeds the maximum number of tokens|input is too long|request entity too large|http\s*413\b/.test(lower)) {
    return 'context_overflow';
  }
  if (/timeout|timed out|超时|etimedout|aborted/.test(lower)) {
    return 'timeout';
  }
  if (/econnreset|econnrefused|econnaborted|enotfound|eai_again|enetunreach|ehostunreach|fetch failed|http\s*(?:408|429|5\d\d)\b|und_err_socket|epipe|overloaded|socket hang up|interrupted .*stream|stream (?:dropped|interrupted)|incomplete .*(?:completion|tool call)|missing finish_reason|invalid .*stream frame|empty sse stream|sse error|rate[_ -]?limit|resource_exhausted|bad_gateway|service_unavailable|server_error|network error|terminated/.test(lower)) {
    return 'transient_network';
  }
  if (/enoent|not found|不存在|未找到/.test(lower)) {
    return 'not_found';
  }
  if (/conflict|stale|mtime|已修改|冲突|multiple matches|不唯一/.test(lower)) {
    return 'conflict';
  }
  if (/mcp|unavailable|离线|未就绪|未启用/.test(lower)) {
    return 'external_unavailable';
  }
  return 'execution_error';
}

export function getFailureGuidance(failureClass: RuntimeFailureClass): string {
  switch (failureClass) {
    case 'invalid_args':
      return '参数格式或字段不合法：请检查工具 schema，修正参数后再调用，不要原样重试。';
    case 'permission_denied':
      return '权限或安全策略拒绝：不要绕过限制，请调整方案或向用户说明限制。';
    case 'conflict':
      return '目标内容已变化或存在多处匹配：请先重新 read_file 获取最新内容和更精确上下文。';
    case 'not_found':
      return '目标路径或资源不存在：请先用 glob_files / list_files 核实准确路径。';
    case 'timeout':
      return '操作超时：请缩小范围、拆分命令或改用后台命令执行。';
    case 'transient_network':
      return '外部网络临时波动：可有限度重试一次，若仍失败则切换替代方案或明确报错。';
    case 'context_overflow':
      return '上下文接近上限：请缩小读取窗口并减少单次输出体积。';
    case 'external_unavailable':
      return '外部依赖不可用：请改用本地工具或向用户明确说明阻塞原因。';
    default:
      return '请先定位根因再修改策略，避免重复提交完全相同的失败调用。';
  }
}

export interface VerificationSpec {
  id: string;
  name: string;
  kind: 'file_exists' | 'command' | 'custom';
  relPath?: string;
  /** A repeated failure needs an external state change before another attempt makes sense. */
  pauseOnUnchangedFailure?: boolean;
  command?: string;
  timeoutMs?: number;
  run?: (ctx: {
    workspaceDir: string;
    mutatedPaths: string[];
    signal?: AbortSignal;
  }) => Promise<{ passed: boolean; summary: string; details?: string }>;
}

export interface VerificationInput {
  remote?: boolean;
  verifyRemoteFiles?: typeof runConsumerAcceptanceChecks;
  runId: string;
  sessionId: string;
  attempt: number;
  workspaceDir: string;
  mutatedPaths: string[];
  hasMutations: boolean;
  specs?: VerificationSpec[];
  additionalChecks?: VerificationSpec[];
  commandFailures?: string[];
  onArtifact?: (artifact: RunArtifactRecord) => void;
  expectedDigests?: ReadonlyMap<string, string>;
  externalWrites?: import('./consumer-verifier.js').ConsumerAcceptanceInput['externalWrites'];
  deletedFiles?: readonly string[];
  signal?: AbortSignal;
}

export interface RuntimeVerificationReport extends VerificationReport {
  deliveryEvidence?: DeliveryEvidence;
}

/**
 * Independent Post-Execution Verification Gate.
 * - Pure Q&A turns with no mutations and no explicit specs are marked `skipped`.
 * - Workspace-mutating turns automatically verify that mutated files exist & are non-corrupt,
 *   plus any configured command/custom verifiers (e.g. typecheck / unit tests).
 */
export async function runVerificationGate(input: VerificationInput): Promise<RuntimeVerificationReport> {
  const effectiveSpecs: VerificationSpec[] = [...(input.specs ?? [])];

  const hasFiles = input.mutatedPaths.length > 0 || Boolean(input.deletedFiles?.length);

  if (!input.specs?.length && !input.additionalChecks?.length) {
    for (const [index, failure] of (input.commandFailures ?? []).entries()) {
      effectiveSpecs.push({
        id: `command_failure_${index}`,
        kind: 'custom',
        name: '命令尚未成功重试',
        run: async () => ({ passed: false, summary: failure }),
      });
    }
  }

  effectiveSpecs.push(...(input.additionalChecks ?? []));
  if (!hasFiles && effectiveSpecs.length === 0) {
    return {
      id: newId('ver'),
      runId: input.runId,
      sessionId: input.sessionId,
      attempt: input.attempt,
      status: 'skipped',
      checks: [],
      summary: '无副作用变更，跳过独立验证',
      createdAt: new Date().toISOString(),
    };
  }

  const checks: VerificationCheckResult[] = [];
  for (const spec of effectiveSpecs) {
    const started = performance.now();
    try {
      if (input.remote && spec.kind !== 'custom')
        throw new Error('文件和命令契约需在项目所在设备执行，不能在控制端代验');
      if (spec.kind === 'file_exists' && spec.relPath) {
        const abs = await resolveConsumerFile(input.workspaceDir, spec.relPath);
        const st = await fs.stat(abs).catch(() => null);
        const digest = input.expectedDigests?.get(spec.relPath);
        const passed = Boolean(st?.isFile() && (!digest || 'sha256:' + sha256Hex(await fs.readFile(abs)) === digest));
        checks.push({
          id: spec.id,
          name: spec.name,
          kind: 'file_exists',
          passed,
          summary: passed
            ? `文件存在 (${st!.size} bytes): ${spec.relPath}`
            : `预期文件缺失、不可读或内容已变化: ${spec.relPath}`,
          durationMs: Math.round(performance.now() - started),
        });
      } else if (spec.kind === 'command' && spec.command) {
        const result = await verifyCommand(input, spec.command, spec.timeoutMs);
        checks.push({ id: spec.id, name: spec.name, kind: 'command', ...result,
          durationMs: Math.round(performance.now() - started) });
      } else if (spec.kind === 'custom' && spec.run) {
        const res = await spec.run({
          workspaceDir: input.workspaceDir,
          mutatedPaths: input.mutatedPaths,
          signal: input.signal,
        });
        checks.push({
          id: spec.id,
          name: spec.name,
          kind: 'custom',
          passed: res.passed,
          summary: res.summary,
          details: res.details,
          durationMs: Math.round(performance.now() - started),
        });
      } else {
        throw new Error('Missing verification target: ' + spec.id);
      }
    } catch (err) {
      checks.push({
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        passed: false,
        summary: `验证执行异常: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: Math.round(performance.now() - started),
      });
    }
  }

  // Verify after configured checks so even a passing build cannot mask a
  // missing or corrupt deliverable. Failures use the existing repair loop.
  let deliveryEvidence: DeliveryEvidence | undefined;
  if (hasFiles) {
    const started = performance.now();
    const files = {
      workspaceDir: input.workspaceDir, modifiedFiles: input.mutatedPaths,
      deletedFiles: input.deletedFiles, expectedDigests: input.expectedDigests,
    };
    if (input.remote) {
      try {
        if (!input.verifyRemoteFiles) throw new Error('远程文件验收不可用');
        const evidence = await input.verifyRemoteFiles(files);
        const removed = new Set(files.deletedFiles);
        const unresolved = [...new Set([...files.modifiedFiles, ...removed])].filter(target =>
          !evidence.verifiedAssertions.some(a => a.ok && a.target === target &&
            a.kind === (removed.has(target) ? 'file_deleted' : 'file_exists')));
        if (unresolved.length && !evidence.failedAssertions.length) throw new Error('远程验收证据不完整');
        deliveryEvidence = evidence;
      } catch (err) {
        deliveryEvidence = { verifiedAssertions: [], unverifiedFiles: files.modifiedFiles, honestStatus: 'failed',
          failedAssertions: [{ kind: 'remote', target: '执行设备', detail: String(err) }] };
      }
    } else {
      deliveryEvidence = await runConsumerAcceptanceChecks({
        ...files, externalWrites: input.externalWrites, existingVerification: { checks },
      });
    }
    const failures = deliveryEvidence.failedAssertions.filter(a => a.kind !== 'verification');
    checks.push({
      id: 'consumer_acceptance', name: '交付文件验收', kind: 'custom',
      passed: failures.length === 0,
      summary: failures.length
        ? failures.map(a => [a.kind, a.target, a.detail].join(': ')).join('\n')
        : deliveryEvidence.unverifiedFiles.length ? '文件可读，代码尚无测试或构建证据' : '交付文件检查通过',
      durationMs: Math.round(performance.now() - started),
    });
  }

  const failedChecks = checks.filter((c) => !c.passed);
  const status = failedChecks.length === 0 ? 'passed' : 'failed';
  const summary =
    status === 'passed'
      ? `验证通过（${checks.length}/${checks.length} 项检查成功）`
      : `验证失败（${failedChecks.length}/${checks.length} 项未通过）：${failedChecks
          .map((f) => f.summary)
          .join('；')}`;

  return {
    id: newId('ver'),
    runId: input.runId,
    sessionId: input.sessionId,
    attempt: input.attempt,
    status,
    ...(deliveryEvidence && { deliveryEvidence }),
    checks,
    summary,
    createdAt: new Date().toISOString(),
  };
}

/** Both descriptors stream directly to one private log. There is no JS output buffer. */
async function verifyCommand(input: VerificationInput, command: string, timeoutMs?: number) {
  input.signal?.throwIfAborted();
  const name = newId('verify') + '.txt';
  const relPath = '.o-artifacts/' + name;
  const abs = await safeResolveReal(input.workspaceDir, relPath);
  await fs.mkdir(dirname(abs), { recursive: true });
  const log = await fs.open(abs, 'wx', 0o600);
  const windows = process.platform === 'win32';
  let exit: number | null;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    input.signal?.throwIfAborted();
    const shell = windows ? buildWindowsShellCommand(command) : { file: '/bin/sh', args: ['-c', command] };
    const child = spawn(shell.file, shell.args,
      { cwd: input.workspaceDir, windowsHide: true, env: buildSanitizedEnv(), detached: !windows,
        stdio: windows ? ['ignore', 'pipe', 'pipe'] : ['ignore', log.fd, log.fd] });
    let terminating: Promise<void> | undefined;
    const terminate = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      if (windows) {
        const kill = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' });
        terminating = once(kill, 'close').then(([code]) => {
          if (code) child.kill();
        }, () => { child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL'); }
      }
    };
    input.signal?.addEventListener('abort', terminate, { once: true });
    try {
      if (timeoutMs !== undefined) {
        const deadline = performance.now() + timeoutMs;
        const schedule = () => {
          const remaining = deadline - performance.now();
          // Node timers accept signed 32-bit milliseconds. Chain longer caller deadlines.
          if (remaining > 0) timer = setTimeout(schedule, Math.min(remaining, 0x7fffffff));
          else { timedOut = true; terminate(); }
        };
        schedule();
      }
      const closed = once(child, 'close');
      if (windows) {
        const writer = createWriteStream(abs, { fd: log.fd, autoClose: false });
        let failure: Error | undefined;
        const fail = (error: Error) => { failure ??= error; terminate(); };
        writer.on('error', fail);
        for (const pipe of [child.stdout!, child.stderr!]) {
          const decoder = createCommandOutputDecoder();
          pipe.on('error', fail);
          writer.once('error', () => pipe.resume());
          pipe.on('data', (chunk: Buffer) => {
            if (!failure && !writer.write(decoder.write(chunk))) {
              pipe.pause();
              writer.once('drain', () => pipe.resume());
            }
          });
          pipe.once('end', () => { if (!failure) writer.write(decoder.end()); });
        }
        try {
          [exit] = await closed;
        } finally {
          await new Promise<void>(resolve => writer.end(resolve));
        }
        if (failure) throw failure;
      } else {
        [exit] = await closed;
      }
      exit = normalizeExitCode(exit);
      await terminating;
      await log.sync();
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', terminate);
    }
  } finally {
    await log.close();
  }
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(abs)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  const digest = 'sha256:' + hash.digest('hex');
  input.onArtifact?.({ id: newId('art'), runId: input.runId, sessionId: input.sessionId, kind: 'verification_log',
    name, relPath, bytes, digest, createdAt: new Date().toISOString() });
  const passed = exit === 0 && !timedOut && !input.signal?.aborted;
  const reason = timedOut ? 'timeout' : input.signal?.aborted ? 'cancelled' : 'exit=' + exit;
  return { passed, summary: (passed ? '验证命令通过: ' : '验证命令失败 (' + reason + '): ') + command,
    details: 'read_file ' + relPath + ' ' + digest };
}
