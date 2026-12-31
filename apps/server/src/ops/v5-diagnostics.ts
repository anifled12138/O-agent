import type { DatabaseSync } from 'node:sqlite';
import { redactDiagnostic } from '@harness/runtime';

type Fingerprint = { message: string; count: number; latestAt: string };

function hookErrors(db: DatabaseSync, warnings: string[]) {
  const groups = new Map<string, Fingerprint>();
  let total = 0;
  let invalid = 0;
  for (const row of db.prepare('SELECT data FROM ops_error_logs').iterate()) {
    let entry;
    try {
      entry = JSON.parse(String(row.data));
    } catch {
      invalid++;
      continue;
    }
    if (typeof entry?.message !== 'string') {
      invalid++;
      continue;
    }
    if (!/^run\.hook_failed\b/.test(entry.message)) continue;
    // Track 10 writes kind | taskId | hookId | stage | error. Group across tasks.
    const [kind, , hook, stage, ...detail] = entry.message.split(' | ');
    const message = redactDiagnostic(detail.length ? [kind, hook, stage, ...detail].join(' | ') : entry.message);
    const group = groups.get(message) ?? { message, count: 0, latestAt: '' };
    group.count++;
    if (typeof entry.timestamp === 'string' && entry.timestamp > group.latestAt) group.latestAt = entry.timestamp;
    groups.set(message, group);
    total++;
  }
  if (invalid) warnings.push(`Check ops_error_logs for ${invalid} unreadable entries.`);
  const topFingerprints = [...groups.values()].sort((a, b) =>
    b.count - a.count || b.latestAt.localeCompare(a.latestAt) || a.message.localeCompare(b.message));
  return { total, topFingerprints };
}

export function collectV5Diagnostics(db: DatabaseSync) {
  const warnings: string[] = [];
  const unavailableTables: string[] = [];
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  function read<T>(table: string, fallback: T, query: () => T): T {
    if (!tables.has(table)) {
      unavailableTables.push(table);
      warnings.push(`Missing ${table}. Check the database version before interpreting zero counts.`);
      return fallback;
    }
    try {
      return query();
    } catch (error) {
      unavailableTables.push(table);
      warnings.push(`Cannot read ${table}. Check its schema. ${redactDiagnostic(String(error))}`);
      return fallback;
    }
  }
  const evolutionInboxPending = read('evolution_inbox', 0, () =>
    Number(db.prepare("SELECT count(*) AS n FROM evolution_inbox WHERE status='pending'").get()!.n));
  const immunityCards = read('immunity_cards', { candidate: 0, active: 0, deprecated: 0 }, () => {
    const row = db.prepare(`SELECT count(*) FILTER (WHERE status='candidate') AS candidate,
      count(*) FILTER (WHERE status='active') AS active,
      count(*) FILTER (WHERE status='deprecated') AS deprecated FROM immunity_cards`).get()!;
    return { candidate: Number(row.candidate), active: Number(row.active), deprecated: Number(row.deprecated) };
  });
  const compactionCheckpoints = read('turns', { count: 0, totalBytes: 0, maxBytes: 0 }, () => {
    const row = db.prepare(`SELECT count(*) AS n, sum(octet_length(content)) AS bytes,
      max(octet_length(content)) AS largest FROM turns WHERE id GLOB 'context_checkpoint_*'`).get()!;
    return { count: Number(row.n), totalBytes: Number(row.bytes), maxBytes: Number(row.largest) };
  });
  const recentHookErrors = read('ops_error_logs', { total: 0, topFingerprints: [] as Fingerprint[] },
    () => hookErrors(db, warnings));
  const systemOverrides = read('plugin_bindings', 0, () =>
    Number(db.prepare(`SELECT count(*) AS n FROM plugin_bindings
      WHERE origin='system' AND override_bundle_id <> ''`).get()!.n));
  // PluginsStore records errors only. This measures persisted evidence, not live mount state.
  const degradedPlugins = read('plugin_health_events', 0, () =>
    Number(db.prepare("SELECT count(DISTINCT plugin_id) AS n FROM plugin_health_events WHERE level='error'").get()!.n));
  if (evolutionInboxPending) warnings.push(`${evolutionInboxPending} pending proposals. Run POST /api/v2/evolution/reconcile and review remaining approvals.`);
  if (degradedPlugins) warnings.push(`Review health events for ${degradedPlugins} plugins with recorded errors.`);
  if (recentHookErrors.total) warnings.push(`Inspect ${recentHookErrors.total} retained hook failures. Most frequent group occurred ${recentHookErrors.topFingerprints[0].count} times.`);
  return { evolutionInboxPending, immunityCards, compactionCheckpoints, recentHookErrors,
    pluginBindings: { systemOverrides, degradedPlugins }, warnings, unavailableTables };
}
