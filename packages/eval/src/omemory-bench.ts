import { readFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EvalSuiteSummary } from '@harness/protocol';
import {
  listReports as listGoldenReports, saveReport as publishReport, summarize, type Report, type Trial,
} from './golden.js';

const titles = {
  'cross-session-l1-pin': '跨会话置顶偏好与 L1 Token 上限',
  'temp-session-isolation': '临时约束仅对当前会话生效',
  'bitemporal-supersede': '框架迁移后只召回 Hono',
  'bitemporal-history-asof': '按生效时间回溯 Express 和替代关系',
  'chinese-bigram-and-identifier': '中文二元词与代码标识符精准检索',
  'one-hop-link-recall': '从报错一跳召回修复方案',
  'worktree-share-and-isolation': '跨 Worktree 共享项目知识并隔离分支和仓库',
  'chitchat-zero-recall': '寒暄零召回与零额外 Token',
  'hard-delete-zero-residue': '物理删除后重开数据库无残留',
  'kv-cache-prefix-and-redaction': 'L1 前缀字节稳定与凭据脱敏',
};

type CaseId = keyof typeof titles;
const caseIds = Object.keys(titles) as CaseId[];
export const omemoryBenchSuite: EvalSuiteSummary = {
  id: 'omemory-bench',
  name: 'O-Memory V2 长期记忆基准',
  description: '验证双时间轴覆盖、中文二元与标识符 FTS5 检索、多 Worktree 共享与隔离、零召回、物理删除 0 残留、凭据脱敏与 KV Cache 稳定前缀',
  caseCount: caseIds.length,
};

export type EvalRunReport = Report;

export async function scoreOMemoryBench(checks: Record<CaseId, () => void | Promise<void>>): Promise<EvalRunReport> {
  const cases: Trial[] = [];
  for (const caseId of caseIds) {
    const start = performance.now();
    let failureReason: string | undefined;
    try {
      await checks[caseId]();
    } catch (error) {
      failureReason = (error instanceof Error ? error.message : String(error)).slice(0, 650) || 'Check failed';
    }
    cases.push({
      caseId, title: titles[caseId], category: 'backend', passed: failureReason === undefined,
      durationMs: performance.now() - start, failureReason,
      promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, totalTokens: 0,
    });
  }
  // The protocol uses "mock" for offline runs. No model is invoked or billed.
  return { ...summarize('mock', 'local-sqlite', cases), suiteId: omemoryBenchSuite.id };
}

// Keep memory runs below the report root so legacy golden readers never mistake
// them for golden UUID directories. Both suites use the same atomic JSON/Markdown writer.
async function readMemoryReport(dir: string, expected?: Report): Promise<Report> {
  const saved: Report = JSON.parse(await readFile(path.join(dir, 'report.json'), 'utf8'));
  if (saved.runId !== path.basename(dir) || saved.suiteId !== omemoryBenchSuite.id || !Array.isArray(saved.cases))
    throw Error('Invalid memory evaluation report ' + path.basename(dir));
  const { runId, suiteId, mode, modelId, createdAt, cases } = saved;
  const report = { ...summarize(mode, modelId, cases), runId, suiteId, createdAt };
  // Compare the wire representation, where optional undefined fields are absent.
  if (!isDeepStrictEqual(saved, JSON.parse(JSON.stringify(report))) ||
      (expected && !isDeepStrictEqual(saved, JSON.parse(JSON.stringify(expected)))))
    throw Error('Memory report verification failed ' + runId);
  return report;
}

export async function saveReport(root: string, report: Report) {
  if (report.suiteId !== omemoryBenchSuite.id) return publishReport(root, report);
  const dir = await publishReport(path.join(root, omemoryBenchSuite.id), report);
  try {
    await readMemoryReport(dir, report);
    return dir;
  } catch (error) {
    // Only roll back our own successful rename, never a pre-existing run.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

export async function listReports(root: string): Promise<Report[]> {
  const reports = await listGoldenReports(root);
  const dir = path.join(root, omemoryBenchSuite.id);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
      reports.push(await readMemoryReport(path.join(dir, entry.name)));
  }
  return reports.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
