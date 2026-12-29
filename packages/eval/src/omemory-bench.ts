import type { EvalSuiteSummary } from '@harness/protocol';
import type { Report } from './golden.js';
import { scoreOffline } from './offline.js';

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
  return scoreOffline(omemoryBenchSuite, 'local-sqlite', titles, checks);
}
