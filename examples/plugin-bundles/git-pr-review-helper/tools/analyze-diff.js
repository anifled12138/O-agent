({ diffText }) => {
  if (typeof diffText !== 'string') throw Error('Expected diffText');
  const rules = [
    ['auth', /auth|verifyToken|permission|session|jwt|login|access[_-]?control/i, 45, 'Test denied access and expired credentials.'],
    ['crypto', /crypto|encrypt|decrypt|signing|bcrypt|argon2|sha\d+|hmac/i, 35, 'Check key handling and compatibility with stored data.'],
    ['sql', /\.sql\b|\b(?:select|insert into|update .+ set|delete from|drop table|alter table|truncate|query)\b/i, 25, 'Check parameter binding and affected rows.'],
    ['migration', /migrations?|schema\.prisma/i, 35, 'Rehearse upgrade and rollback on representative data.'],
    ['skipped-test', /\b(?:it|test|describe)\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe)\s*\(|@(?:skip|disabled)|pytest\.mark\.skip/i, 40, 'Run the full suite with affected tests enabled.']
  ];
  const findings = [];
  const checklist = [];
  let score = 0, deletions = 0;
  function flag(kind, points, action) {
    if (findings.includes(kind)) return;
    findings.push(kind);
    checklist.push(action);
    score += points;
  }
  for (const line of diffText.split(/\r?\n/)) {
    const header = /^(?:--- |\+\+\+ |diff --git )/.test(line);
    if (!header && !/^[+-]/.test(line)) continue;
    if (!header && line.startsWith('-')) deletions++;
    for (const [kind, pattern, points, action] of rules) {
      if (kind === 'skipped-test' && (header || !line.startsWith('+'))) continue;
      if (pattern.test(line)) flag(kind, points, action);
    }
  }
  if (deletions >= 100) flag('large-deletion', 30, 'Check removed exports, callers and data retention.');
  if (!findings.length) checklist.push('Verify the intended behavior with a focused regression test.');
  const riskLevel = score >= 40 ? 'high' : score >= 20 ? 'medium' : 'low';
  return { riskLevel, score: Math.min(100, score), findings, checklist };
}
