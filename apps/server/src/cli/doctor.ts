import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromiumPath, probeBwrap } from '@harness/eval';
import { HarnessStore } from '../store.js';
import { collectV5Diagnostics } from '../ops/v5-diagnostics.js';
import { EventsStore } from '../store-events.js';
import { ProvidersStore } from '../store-providers.js';
import { display, errorMessage, type Args } from './args.js';

export async function doctor(dataDir: string, args: Args) {
  const file = path.join(dataDir, 'harness.db');
  const existed = existsSync(file);
  let dbOk = false;
  let chain: ReturnType<EventsStore['verifyEventChain']> | undefined;
  let providerCount: number | undefined;
  let v5: ReturnType<typeof collectV5Diagnostics> | undefined;
  let error: string | undefined;
  try {
    // Bootstrap an empty installation once. Never migrate or run recovery against an existing DB.
    if (!existed) new HarnessStore(file).close();
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const checks = db.prepare('PRAGMA integrity_check').all();
      dbOk = checks.length === 1 && checks[0].integrity_check === 'ok';
      if (!dbOk) error = checks.map(row => row.integrity_check).join(', ');
      v5 = collectV5Diagnostics(db);
      providerCount = new ProvidersStore(db).listProviders().length;
      chain = new EventsStore(db).verifyEventChain();
    } finally {
      db.close();
    }
  } catch (err) {
    error = errorMessage(err);
  }
  const eventChainValid = chain?.valid ?? false;
  const chromiumAvailable = Boolean(chromiumPath());
  const bwrapAvailable = await probeBwrap().catch(() => false);
  const ok = dbOk && eventChainValid;
  const summary: string[] = [];
  if (v5) {
    const { immunityCards: cards, compactionCheckpoints: checkpoints, pluginBindings } = v5;
    if (cards.active || cards.candidate || cards.deprecated)
      summary.push(`V5 immunity cards: ${cards.active} active, ${cards.candidate} candidate, ${cards.deprecated} deprecated`);
    if (checkpoints.count)
      summary.push(`V5 checkpoints: ${checkpoints.count}, ${checkpoints.totalBytes} bytes total, ${checkpoints.maxBytes} bytes largest`);
    if (pluginBindings.systemOverrides) summary.push(`V5 system overrides: ${pluginBindings.systemOverrides}`);
    summary.push(...v5.warnings.map(warning => '[V5 warning] ' + warning));
  }
  display(args, {
    ok, nodeVersion: process.version, dbExists: existsSync(file), initialized: !existed && dbOk,
    dbOk, eventChainValid, chain, providerCount, chromiumAvailable, bwrapAvailable, error, v5,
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
