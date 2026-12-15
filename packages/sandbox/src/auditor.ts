import type { StaticAuditIssue, StaticAuditReport } from '@harness/protocol';

const FORBIDDEN_PATTERNS: Array<{ rule: string; regex: RegExp; message: string; l1Only?: boolean }> = [
  { rule: 'no-child-process', regex: /\bchild_process\b/, message: 'Direct child_process access is prohibited; use Host Resource Broker.' },
  { rule: 'no-direct-fs', regex: /(?:['"](?:node:)?fs(?:\/promises)?['"]|(?<!broker\.)\bfs\s*\.)/, message: 'Direct filesystem imports or calls are prohibited; declare fsReadPaths/fsWritePaths and use broker.fs.' },
  { rule: 'no-direct-net', regex: /(?:['"](?:node:)?(?:net|dgram|http|https|http2|tls)['"]|(?<!broker\.)\b(?:net|dgram|http|https|http2|tls)\s*\.)/, message: 'Direct network modules are prohibited; declare netHttpsHosts and use broker.http.' },
  { rule: 'no-eval', regex: /\b(?:eval|Function)\s*\(/, message: 'Dynamic eval/Function constructor is prohibited.' },
  { rule: 'no-process-env', regex: /\bprocess\.(?:env|exit|kill|binding|dlopen)\b/, message: 'Direct process inspection or env access is prohibited; use broker.secret.' },
  { rule: 'no-require', regex: /\brequire\s*\(/, message: 'Dynamic require() is prohibited inside sandboxed capabilities.' },
  { rule: 'no-import-meta', regex: /\bimport\s*\(/, message: 'Dynamic import() is prohibited inside sandboxed capabilities.' },
  { rule: 'no-proto-pollution', regex: /__proto__|constructor\s*\[\s*['"]prototype['"]\s*\]/, message: 'Prototype chain manipulation is prohibited.' },
  { rule: 'l1-no-fetch', regex: /\bfetch\s*\(/, message: 'L1 pure fragments cannot perform network fetch.', l1Only: true },
  { rule: 'l1-no-nondeterminism', regex: /\b(?:Math\.random|Date\.now|new\s+Date)\b/, message: 'L1 pure fragments must be deterministic (no Math.random/Date).', l1Only: true },
];

/**
 * Static Security Auditor for candidate capability source code.
 * Enforces defense-in-depth before L1 Fragment or L2/L3 Release execution.
 */
export function auditCapabilitySource(
  sourceCode: string,
  tier: 'L1_FRAGMENT' | 'L2_CAPSULE' | 'L3_RELEASE',
): StaticAuditReport {
  const issues: StaticAuditIssue[] = [];
  const lines = sourceCode.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.l1Only && tier === 'L3_RELEASE') continue;
      if (rule.regex.test(line)) {
        issues.push({
          severity: 'error',
          rule: rule.rule,
          message: rule.message,
          line: i + 1,
        });
      }
    }
  }

  if (Buffer.byteLength(sourceCode, 'utf8') > 256 * 1024) {
    issues.push({
      severity: 'error',
      rule: 'max-source-size',
      message: 'Capability source exceeds 256 KiB limit.',
    });
  }

  return {
    passed: issues.every((i) => i.severity !== 'error'),
    issues,
    scannedAt: new Date().toISOString(),
  };
}
