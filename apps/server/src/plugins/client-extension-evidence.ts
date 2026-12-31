import type { ClientExtensionStoredReport, ClientExtensionView } from '@harness/protocol';

export function rendererEvidence(extension: ClientExtensionView) {
  // The service keeps one Map entry per (clientId, bootId) in first-seen order.
  // A reload keeps sessionStorage's clientId but resets generation. A late update
  // to an older entry must not supersede a newer boot or another window.
  const latest = new Map<string, ClientExtensionStoredReport>();
  for (const report of extension.reports) latest.set(report.clientId, report);
  const reports = [...latest.values()].filter(r => r.online && r.source === extension.activeSource &&
    r.attemptedRevision === extension.revision);
  const failed = reports.find(r => r.phase === 'degraded' || r.phase === 'quarantined' || r.lastError);
  const error = extension.error ?? failed?.lastError?.message ?? failed?.phase;
  const applied = reports.some(r => r.phase === 'active' && r.appliedRevision === extension.revision);
  const state = !extension.enabled ? 'unmounted' : error ? 'failed'
    : extension.trusted && applied ? 'mounted' : 'suspended';
  return { state, error, reports } as const;
}
