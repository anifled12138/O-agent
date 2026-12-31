import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { workspacePath } from '@harness/dag';
import type { Microkernel } from '@harness/kernel';
import type { HarnessStore } from './store.js';
import { OpsError, promiseKinds, type GoalPromise } from './store-ops.js';

type Host = { kernel: Microkernel; store: HarnessStore };
// The route constructs a store-only heartbeat. Share the live registry supplied by
// the scheduler and promise tools, scoped to the lifetime of that server's store.
const registries = new WeakMap<HarnessStore, Microkernel>();
type VerificationHost = { store: HarnessStore; kernel?: Microkernel };
const version: string = process.env.O_AGENT_BUILD_VERSION || createRequire(import.meta.url)('../package.json').version;

function required(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim()) throw new OpsError(400, 'Missing ' + field);
  return value;
}

async function check({ kernel, store }: VerificationHost, p: GoalPromise) {
  const target = p.checkTarget;
  if (p.checkKind === 'capability_active') {
    if (!kernel) throw new Error('Capability registry unavailable');
    const found = kernel.listActiveCapabilities().some(c => c.name === target || c.id === target);
    return { healthy: found, evidence: found ? 'active capability' : 'missing capability' };
  }
  if (p.checkKind === 'extension_active') {
    const lookup = kernel?.getService<(id: string) => Promise<boolean>>('ops.extensionActive');
    if (!lookup) throw new Error('Extension registry unavailable');
    const found = await lookup(target);
    return { healthy: found, evidence: found ? 'active extension' : 'missing or inactive extension' };
  }
  const session = store.getSession(p.sessionId);
  if (!session) return { healthy: false, evidence: 'session unavailable' };
  const file = await workspacePath(session.workspaceDir, target);
  if (!(await stat(file)).isFile()) return { healthy: false, evidence: 'not a regular file' };
  if (p.checkKind === 'file_exists') return { healthy: true, evidence: 'regular file exists' };
  const needle = Buffer.from(required(p.expectedValue, 'expectedValue'));
  const hash = createHash('sha256');
  let healthy = false;
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    if (healthy) continue;
    const bytes = Buffer.concat([tail, chunk]);
    healthy = bytes.includes(needle);
    // Only a proper prefix of the literal can straddle the next chunk boundary.
    tail = bytes.subarray(Math.max(0, bytes.length - needle.length + 1));
  }
  return { healthy, evidence: (healthy ? 'substring present' : 'substring missing') + ', sha256=' + hash.digest('hex') };
}

// Healthy is an ongoing commitment. Explicit checks and session events must detect same-build drift.
export async function verifyActivePromises(host: VerificationHost, options: {
  sessionId?: string; onlyOnVersionChange?: boolean; runtimeVersion?: string;
} = {}) {
  const { ops } = host.store;
  if (host.kernel) registries.set(host.store, host.kernel);
  const kernel = host.kernel ?? registries.get(host.store);
  const build = options.runtimeVersion ?? version;
  const checked: GoalPromise[] = [];
  const changes: string[] = [];
  let registryUnavailable = false;
  for (const p of ops.listPromises(options.sessionId, true, options.onlyOnVersionChange ? build : undefined)) {
    if (ops.getPromise(p.id)?.status === 'cancelled') continue;
    if (!kernel && !p.checkKind.startsWith('file_')) {
      registryUnavailable = true;
      continue;
    }
    const result = await check({ store: host.store, kernel }, p).catch((error: NodeJS.ErrnoException) => ({
      healthy: false, evidence: error.code ?? 'check unavailable or unsafe path',
    }));
    const row = ops.recordPromiseCheck(p, result.healthy ? 'healthy' : 'degraded',
      p.checkTarget + ': ' + result.evidence, build);
    if (!row) continue;
    checked.push(row);
    if (row.status !== p.status) changes.push(row.id);
  }
  return registryUnavailable ? { checked, changes, registryUnavailable } : { checked, changes };
}

export async function managePromises(host: Host, sessionId: string, args: Record<string, unknown>) {
  registries.set(host.store, host.kernel);
  const { ops } = host.store;
  switch (args.action) {
    case 'list': return { promises: ops.listPromises(sessionId) };
    case 'cancel': return { promise: ops.cancelPromise(required(args.id, 'id'), sessionId) };
    case 'verify': return verifyActivePromises(host, { sessionId, onlyOnVersionChange: args.onlyOnVersionChange === true });
    case 'register': {
      const session = host.store.getSession(sessionId);
      if (!session) throw new OpsError(404, 'Session missing');
      const checkKind = promiseKinds.find(k => k === args.checkKind);
      if (!checkKind) throw new OpsError(400, 'Invalid checkKind');
      const checkTarget = required(args.checkTarget, 'checkTarget');
      if (checkKind.startsWith('file_')) await workspacePath(session.workspaceDir, checkTarget);
      if (checkKind !== 'file_contains' && args.expectedValue !== undefined)
        throw new OpsError(400, 'Only file_contains accepts expectedValue');
      return { promise: ops.registerPromise({ sessionId, goalSummary: required(args.goalSummary, 'goalSummary'),
        checkKind, checkTarget, expectedValue: checkKind === 'file_contains' ? required(args.expectedValue, 'expectedValue') : null,
        undoHint: args.undoHint === undefined ? null : required(args.undoHint, 'undoHint') }) };
    }
    default: throw new OpsError(400, 'Invalid action');
  }
}
