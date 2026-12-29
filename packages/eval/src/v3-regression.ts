import type { EvalSuiteSummary } from '@harness/protocol';
import { scoreOffline, type OfflineCheck } from './offline.js';

const titles = {
  'coding-fix-and-diagnostics': 'CRLF edits, diagnostics and command streaming',
  'browser-e2e-gate': 'Chromium console error repair and reload',
  'omemory-v2-bench': 'O-Memory V2',
  'thin-harness-schema-budget': 'Turn-1 tool schema budget',
  'kv-cache-prefix-stability': 'L1 prefix stability across L2 recalls',
};

export const v3RegressionSuite: EvalSuiteSummary = {
  id: 'v3-regression',
  name: 'O-Agent V3 综合量化回归基准',
  description: '验证代码修复、浏览器验收、长期记忆、首轮工具预算和多轮系统提示词前缀稳定性',
  caseCount: Object.keys(titles).length,
};

export function scoreV3Regression(checks: Record<keyof typeof titles, OfflineCheck>) {
  return scoreOffline(v3RegressionSuite, 'local-v3', titles, checks);
}
