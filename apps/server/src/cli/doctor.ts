import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workspaceCAS } from '@harness/dag';
import { chromiumPath, probeBwrap } from '@harness/eval';
import { HarnessStore } from '../store.js';
import { collectV5Diagnostics } from '../ops/v5-diagnostics.js';
import { EventsStore } from '../store-events.js';
import { ProvidersStore } from '../store-providers.js';
import { display, errorMessage, type Args } from './args.js';

function formatStorageSize(bytes: number) {
  const kb = 1024; // Binary units for SQLite page sizes.
  if (bytes < kb) return `${bytes} B`;
  if (bytes < kb * kb) return `${Number((bytes / kb).toFixed(1))} KB`;
  return `${Number((bytes / (kb * kb)).toFixed(1))} MB`;
}

function reconcile(file: string) {
  const store = new HarnessStore(file);
  try {
    store.evolution.bindMemory(store.memory);
    return store.memory.transaction(() => {
      const beforePending = Number(store.getRawDb().prepare(
        "SELECT count(*) AS n FROM evolution_inbox WHERE status='pending'").get()!.n);
      return { beforePending, ...store.evolution.reconcilePendingInbox() };
    });
  } finally {
    store.close();
  }
}

type DoctorArgs = Args & { flags: { 'prune-cas-temps'?: boolean; 'min-age-ms'?: string } };

export async function doctor(dataDir: string, args: DoctorArgs) {
  const file = path.join(dataDir, 'harness.db');
  const cas = workspaceCAS();
  let casStats: Awaited<ReturnType<typeof cas.stats>> | undefined;
  let casPruned: Awaited<ReturnType<typeof cas.pruneOrphanTemps>> | undefined;
  let reconciled: (ReturnType<typeof reconcile> & { afterPending: number }) | undefined;
  let dbOk = false;
  let chain: ReturnType<EventsStore['verifyEventChain']> | undefined;
  let providerCount: number | undefined;
  let v5: ReturnType<typeof collectV5Diagnostics> | undefined;
  let error: string | undefined;
  function inspect() {
    dbOk = false;
    chain = undefined;
    v5 = undefined;
    providerCount = undefined;
    if (!existsSync(file)) throw Error('Missing database: ' + file);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const checks = db.prepare('PRAGMA integrity_check').all();
      dbOk = checks.length === 1 && checks[0].integrity_check === 'ok';
      if (!dbOk) throw Error('SQLite integrity_check failed: ' + checks.map(row => row.integrity_check).join(', '));
      v5 = collectV5Diagnostics(db);
      providerCount = new ProvidersStore(db).listProviders().length;
      chain = new EventsStore(db).verifyEventChain();
      if (!chain.valid) throw Error('Invalid event chain at ' + chain.brokenEventId);
      return v5;
    } finally {
      db.close();
    }
  }
  try {
    casStats = await cas.stats();
    const age = args.flags['min-age-ms'];
    const minAgeMs = age === undefined ? undefined : Number(age);
    if (age !== undefined && !args.flags['prune-cas-temps'])
      throw Error('--min-age-ms requires --prune-cas-temps');
    if (minAgeMs !== undefined && (!age?.trim() || !Number.isFinite(minAgeMs) || minAgeMs < 0))
      throw Error('--min-age-ms must be a finite non-negative number');
    inspect();
    if (args.flags['prune-cas-temps'] === true) {
      casStats = undefined;
      const pruned = await cas.pruneOrphanTemps(minAgeMs);
      casStats = await cas.stats();
      casPruned = pruned;
    }
    if (args.flags.reconcile) {
      const result = reconcile(file);
      const after = inspect();
      if (after.unavailableTables.includes('evolution_inbox')) throw Error('Cannot verify evolution_inbox after reconciliation');
      const afterPending = after.evolutionInboxPending;
      if (afterPending !== result.pendingHumanApprovalCount)
        throw Error(`Reconciliation readback mismatch: expected ${result.pendingHumanApprovalCount} pending, found ${afterPending}`);
      reconciled = { ...result, afterPending };
    }
  } catch (err) {
    error = errorMessage(err);
  }
  const eventChainValid = chain?.valid ?? false;
  const chromiumAvailable = Boolean(chromiumPath());
  const bwrapAvailable = await probeBwrap().catch(() => false);
  const ok = dbOk && eventChainValid && error === undefined && (!args.flags.reconcile || !!reconciled);
  const summary: string[] = [];
  if (casStats && (casStats.objectCount || casStats.orphanTempCount)) {
    const { objectCount, totalBytes, orphanTempCount, orphanTempBytes } = casStats;
    summary.push(`CAS store: ${objectCount} object${objectCount === 1 ? '' : 's'} (${formatStorageSize(totalBytes)}), ` +
      `${orphanTempCount} orphan temp${orphanTempCount === 1 ? '' : 's'} (${formatStorageSize(orphanTempBytes)})`);
  }
  if (casPruned)
    summary.push(`Pruned CAS orphan temps: ${casPruned.removedCount} removed (${casPruned.freedBytes} bytes freed)`);
  if (reconciled) {
    const { beforePending, afterPending, archivedCount, autoActivatedCount, pendingHumanApprovalCount } = reconciled;
    summary.push(`Inbox pending: ${beforePending} before, ${afterPending} after. Archived: ${archivedCount}, auto-activated: ${autoActivatedCount}, awaiting human approval: ${pendingHumanApprovalCount}`);
  }
  if (v5) {
    const { storage, activeRuns, goalPromises } = v5;
    if (storage)
      summary.push(`SQLite storage: ${storage.journalMode.toUpperCase()} (${formatStorageSize(storage.estimatedBytes)}, ${storage.pageCount} pages)`);
    if (activeRuns.total > 0)
      summary.push(`Active runs: ${activeRuns.total} (${activeRuns.staleCount} stale)`);
    if (goalPromises.active || goalPromises.healthy || goalPromises.degraded)
      summary.push(`Goal promises: ${goalPromises.active} active, ${goalPromises.healthy} healthy, ${goalPromises.degraded} degraded`);
    const { immunityCards: cards, compactionCheckpoints: checkpoints, pluginBindings } = v5;
    if (cards.active || cards.candidate || cards.deprecated)
      summary.push(`V5 immunity cards: ${cards.active} active, ${cards.candidate} candidate, ${cards.deprecated} deprecated`);
    if (checkpoints.count)
      summary.push(`V5 checkpoints: ${checkpoints.count}, ${checkpoints.totalBytes} bytes total, ${checkpoints.maxBytes} bytes largest`);
    if (pluginBindings.systemOverrides) summary.push(`V5 system overrides: ${pluginBindings.systemOverrides}`);
    summary.push(...v5.warnings.map(warning => '[V5 warning] ' + warning));
  }
  display(args, {
    ok, nodeVersion: process.version, dbExists: existsSync(file), initialized: false, reconciled,
    dbOk, eventChainValid, chain, providerCount, chromiumAvailable, bwrapAvailable, error, v5, casStats, casPruned,
  }, [
    'Node.js ' + process.version,
    (dbOk ? '[ok]' : '[failed]') + ' SQLite integrity ' + file,
    (eventChainValid ? '[ok]' : '[failed]') + ' SHA-256 event chain ' + (chain?.brokenEventId ?? ''),
    'Configured providers ' + (providerCount ?? 'unknown'),
    'Chromium ' + (chromiumAvailable ? 'available' : 'unavailable'),
    'bwrap ' + (bwrapAvailable ? 'available' : 'unavailable'),
    ...(error ? [error] : []),
    ...summary,
  ]);
  return ok ? 0 : 1;
}
