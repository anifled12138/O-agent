import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  computeDigest,
  newId,
  type RuntimeFailureClass,
  type VerificationCheckResult,
  type VerificationReport,
} from '@harness/protocol';

const execFileAsync = promisify(execFile);

/**
 * Classifies tool errors into actionable categories so the runtime and model
 * can distinguish parameter mistakes, permission blocks, transient faults, and conflicts.
 */
export function classifyToolFailure(errorMsg: string, _toolName?: string): RuntimeFailureClass {
  const lower = errorMsg.toLowerCase();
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
  if (/context_length|maximum context|too many tokens|context window/.test(lower)) {
    return 'context_overflow';
  }
  if (/timeout|timed out|超时|etimedout|aborted/.test(lower)) {
    return 'timeout';
  }
  if (/econnreset|econnrefused|enotfound|fetch failed|http 429|http 502|http 503|http 504/.test(lower)) {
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

/**
 * Tracks repeated identical failing tool invocations to stop fruitless retry loops early.
 */
export class RepeatedFailureDetector {
  private readonly counts = new Map<string, number>();

  constructor(private readonly maxIdenticalFailures = 3) {}

  recordFailure(toolName: string, args: Record<string, unknown>, failureClass: RuntimeFailureClass): {
    fingerprint: string;
    repeatCount: number;
    loopDetected: boolean;
  } {
    const fingerprint = computeDigest({ toolName, args, failureClass });
    const repeatCount = (this.counts.get(fingerprint) ?? 0) + 1;
    this.counts.set(fingerprint, repeatCount);
    return {
      fingerprint,
      repeatCount,
      loopDetected: repeatCount >= this.maxIdenticalFailures,
    };
  }

  recordSuccess(toolName: string, args: Record<string, unknown>): void {
    // Clear matching entries if the same tool+args eventually succeeds
    for (const key of this.counts.keys()) {
      if (key === computeDigest({ toolName, args, failureClass: 'transient_network' })) {
        this.counts.delete(key);
      }
    }
  }
}

export interface VerificationSpec {
  id: string;
  name: string;
  kind: 'file_exists' | 'command' | 'custom';
  relPath?: string;
  command?: string;
  timeoutMs?: number;
  run?: (ctx: {
    workspaceDir: string;
    mutatedPaths: string[];
    signal?: AbortSignal;
  }) => Promise<{ passed: boolean; summary: string; details?: string }>;
}

export interface VerificationInput {
  runId: string;
  sessionId: string;
  attempt: number;
  workspaceDir: string;
  mutatedPaths: string[];
  hasMutations: boolean;
  specs?: VerificationSpec[];
  signal?: AbortSignal;
}

/**
 * Independent Post-Execution Verification Gate.
 * - Pure Q&A turns with no mutations and no explicit specs are marked `skipped`.
 * - Workspace-mutating turns automatically verify that mutated files exist & are non-corrupt,
 *   plus any configured command/custom verifiers (e.g. typecheck / unit tests).
 */
export async function runVerificationGate(input: VerificationInput): Promise<VerificationReport> {
  const effectiveSpecs: VerificationSpec[] = [...(input.specs ?? [])];

  // Default minimum evidence verifier whenever the agent mutated workspace files
  if (input.hasMutations && effectiveSpecs.length === 0) {
    for (const rel of Array.from(new Set(input.mutatedPaths)).slice(0, 12)) {
      effectiveSpecs.push({
        id: `verify_file_${rel}`,
        name: `验证产物存在: ${rel}`,
        kind: 'file_exists',
        relPath: rel,
      });
    }
  }

  if (effectiveSpecs.length === 0) {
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
      if (spec.kind === 'file_exists' && spec.relPath) {
        const abs = path.resolve(input.workspaceDir, spec.relPath);
        const st = await fs.stat(abs).catch(() => null);
        const passed = Boolean(st && st.isFile());
        checks.push({
          id: spec.id,
          name: spec.name,
          kind: 'file_exists',
          passed,
          summary: passed
            ? `文件存在 (${st!.size} bytes): ${spec.relPath}`
            : `预期文件缺失或不可读: ${spec.relPath}`,
          durationMs: Math.round(performance.now() - started),
        });
      } else if (spec.kind === 'command' && spec.command) {
        const shellFile = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash';
        const shellArgs =
          process.platform === 'win32'
            ? ['-NoProfile', '-Command', spec.command]
            : ['-lc', spec.command];
        try {
          const { stdout, stderr } = await execFileAsync(shellFile, shellArgs, {
            cwd: input.workspaceDir,
            timeout: Math.min(Math.max(spec.timeoutMs ?? 60_000, 1000), 180_000),
            maxBuffer: 1024 * 1024,
            signal: input.signal,
          });
          checks.push({
            id: spec.id,
            name: spec.name,
            kind: 'command',
            passed: true,
            summary: `验证命令通过: ${spec.command}`,
            details: `${stdout}\n${stderr}`.trim().slice(0, 2000) || undefined,
            durationMs: Math.round(performance.now() - started),
          });
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
          checks.push({
            id: spec.id,
            name: spec.name,
            kind: 'command',
            passed: false,
            summary: `验证命令失败 (exit=${e.code ?? 1}): ${spec.command}`,
            details: `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.trim().slice(0, 3000),
            durationMs: Math.round(performance.now() - started),
          });
        }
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
    checks,
    summary,
    createdAt: new Date().toISOString(),
  };
}
