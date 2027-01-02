import { scheduleDeadline, schemaFor } from '@harness/kernel';
import { Worker } from 'node:worker_threads';
import type { JsonSchema } from '@harness/protocol';
import { auditCapabilitySource } from './auditor.js';
import type { HostResourceBroker } from './broker.js';

function workerError(message: string, timeout = false) {
  return Object.assign(new Error(message), { code: timeout ? 'ERR_WORKER_TIMEOUT' : 'ERR_WORKER_RUNTIME' });
}

function checkLimits(timeoutMs: number, maxMemoryMb: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxMemoryMb) || maxMemoryMb <= 0)
    throw new RangeError('Expected positive worker deadline and heap quota');
}

function workerDeadline(worker: Worker, label: string, timeoutMs: number, reject: (error: Error) => void, signal?: AbortSignal) {
  const controller = new AbortController();
  const pending = new Set<Promise<void>>();
  let settled = false;
  const abort = () => finish(() => reject(signal?.reason));
  const finish = (deliver: () => void) => {
    if (settled) return;
    settled = true;
    cancel();
    signal?.removeEventListener('abort', abort);
    controller.abort();
    // Join the worker and any already dispatched host operations before returning.
    void Promise.all([worker.terminate(), ...pending]).then(deliver).catch(reject);
  };
  const cancel = scheduleDeadline(timeoutMs, () => {
    finish(() => reject(workerError(`${label} timed out after ${timeoutMs}ms`, true)));
  });
  worker.on('error', (error) => finish(() => reject(error)));
  worker.on('exit', (code) => {
    finish(() => reject(workerError(`${label} worker exited unexpectedly (code=${code})`)));
  });
  worker.on('messageerror', error => finish(() => reject(error)));
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  function track(operation: Promise<void>) {
    pending.add(operation);
    void operation.then(() => pending.delete(operation), error => {
      pending.delete(operation);
      finish(() => reject(error));
    });
  }
  return { finish, settled: () => settled, track, rpcSignal: controller.signal };
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  pathLabel = '$',
): string[] {
  const validate = schemaFor(schema);
  if (validate(value)) return [];
  return (validate.errors ?? []).map(e => pathLabel + e.instancePath + ' ' + e.message);
}

// Install the bridge before evaluating source, in a separate lexical scope.
// Neither host objects nor host promises cross the guest-facing API. Even
// exceptions, RPC replies and final results cross as primitive JSON strings.
const INSTALL = String.raw`
"use strict";
(send, secretGetSync, inputJson, pure) => {
  const { parse, stringify } = JSON;
  const freeze = Object.freeze;
  const record = fields => freeze(Object.assign(Object.create(null), fields));
  const input = parse(inputJson);
  const pending = new Map();
  let id = 0;
  function callBroker(method, args) {
    const key = ++id;
    const payload = stringify({ type: 'rpc', id: key, method, args });
    const promise = new Promise((resolve, reject) => {
      pending.set(key, { resolve, reject });
      if (!send(payload)) {
        pending.delete(key);
        reject(new Error('Could not send broker RPC'));
      }
    });
    if (pending.has(key)) pending.get(key).promise = promise;
    return promise;
  }
  const broker = record({
    hostBridge: record({ web_fetch: freeze(args => callBroker('host.web_fetch', [args])) }),
    fs: record({
      read: freeze(p => callBroker('fs.read', [String(p)])),
      write: freeze((p, c) => callBroker('fs.write', [String(p), String(c)])),
    }),
    http: record({ fetch: freeze((url, init) => callBroker('http.fetch', [String(url), init])) }),
    secret: record({
      get: freeze(name => {
        const res = parse(secretGetSync(String(name)));
        if (!res.ok) throw new Error(res.error || 'Secret denied');
        return res.value;
      }),
    }),
  });
  if (pure) {
    delete Math.random;
    delete globalThis.Date;
  }
  delete globalThis.console;
  delete globalThis.SharedArrayBuffer;
  delete globalThis.Atomics;
  for (const ctor of [Function, Object, Array, Error, Promise, Map, Set, String, Number, Boolean, RegExp]) {
    freeze(ctor.prototype);
    freeze(ctor);
  }
  freeze(JSON);
  freeze(Math);
  return record({
    receive: raw => {
      const msg = parse(raw);
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.value);
      else entry.reject(new Error(msg.error));
    },
    run: async fn => {
      try {
        const result = await (pure ? fn(input) : fn(input, broker));
        // Do not acknowledge completion while a fire-and-forget RPC is pending.
        while (pending.size) await Promise.all(Array.from(pending.values(), x => x.promise));
        if (!send(stringify({ type: 'done', ok: true, resultJson: stringify(result ?? null) }))) throw new Error('Result transport failed');
      } catch (err) {
        send(stringify({ type: 'done', ok: false, error: String(err?.message ?? err) }));
      }
    }
  });
}
`;

const WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
const ctx = vm.createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});
const send = Object.freeze(Object.setPrototypeOf(raw => {
  if (typeof raw !== 'string') return false;
  try {
    parentPort.postMessage(JSON.parse(raw));
    return true;
  } catch {
    // Keep host exceptions on this side of the bridge.
    return false;
  }
}, null));
const secretGetSync = Object.freeze(Object.setPrototypeOf(name => {
  if (!workerData.secretSyncBuf) return JSON.stringify({ ok: false, error: 'Secret broker unavailable' });
  const ctrl = new Int32Array(workerData.secretSyncBuf, 0, 2);
  const bytes = new Uint8Array(workerData.secretSyncBuf, 8);
  Atomics.store(ctrl, 0, 0);
  parentPort.postMessage({ type: 'secret_sync', name: String(name) });
  const waitRes = Atomics.wait(ctrl, 0, 0, 5000);
  if (waitRes === 'timed-out') return JSON.stringify({ ok: false, error: 'Secret broker timeout' });
  const status = Atomics.load(ctrl, 0);
  const len = Atomics.load(ctrl, 1);
  const payload = Buffer.from(bytes.subarray(0, len)).toString('utf8');
  return JSON.stringify(status === 1 ? { ok: true, value: payload } : { ok: false, error: payload });
}, null));
const install = vm.runInContext(${JSON.stringify(INSTALL)}, ctx);
const bridge = install(send, secretGetSync, workerData.inputJson, workerData.pure);
parentPort.on('message', msg => bridge.receive(JSON.stringify(msg)));
try {
  bridge.run(vm.runInContext('"use strict";\\n(' + workerData.sourceCode + '\\n)', ctx));
} catch {
  parentPort.postMessage({ type: 'done', ok: false, error: 'Could not evaluate capability function' });
}
`;

/**
 * L1 Pure-Function Sandbox:
 * Runs in an ephemeral Worker Thread + frozen VM context with ZERO FS/Net/Env/Random/Time access,
 * V8 heap limits, a worker deadline including startup, and JSON Schema validation.
 */
export async function runPureFragment(params: {
  sourceCode: string;
  input: Record<string, unknown>;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  /** Cancellation joins the worker before rejecting with the signal reason. */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxMemoryMb?: number;
}): Promise<{ output: Record<string, unknown>; durationMs: number }> {
  params.signal?.throwIfAborted();
  const audit = auditCapabilitySource(params.sourceCode, 'L1_FRAGMENT');
  if (!audit.passed) {
    throw new Error(
      `L1 static security audit failed: ${audit.issues.map((i) => `${i.rule}: ${i.message}`).join('; ')}`,
    );
  }
  if (params.inputSchema) {
    const errs = validateJsonSchema(params.input, params.inputSchema, 'input');
    if (errs.length > 0) {
      throw new Error(`Input schema validation failed: ${errs.join('; ')}`);
    }
  }

  const started = performance.now();
  // Match BootstrapEngine's DEFAULT_L1_PERMISSIONS when called directly.
  const timeoutMs = params.timeoutMs ?? 3000;
  const maxMemoryMb = params.maxMemoryMb ?? 64;

  checkLimits(timeoutMs, maxMemoryMb);
  const rawOutput = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(WORKER_BOOTSTRAP, {
      eval: true,
      env: {},
      workerData: {
        sourceCode: params.sourceCode,
        inputJson: JSON.stringify(params.input),
        pure: true,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: maxMemoryMb,
      },
    });

    const { finish } = workerDeadline(worker, 'L1 fragment', timeoutMs, reject, params.signal);
    worker.on('message', (msg: { ok: boolean; resultJson?: string; error?: string; timeout?: boolean }) => {
      finish(() => {
        if (!msg.ok) {
          reject(workerError(`L1 fragment runtime error: ${msg.error}`, msg.timeout));
          return;
        }
        try {
          resolve(JSON.parse(msg.resultJson ?? 'null'));
        } catch (e) {
          reject(new Error(`L1 fragment produced non-JSON output: ${String(e)}`));
        }
      });
    });
  });

  if (typeof rawOutput !== 'object' || rawOutput === null || Array.isArray(rawOutput)) {
    throw new Error('L1 fragment must return a JSON object');
  }
  const output = rawOutput as Record<string, unknown>;
  if (params.outputSchema) {
    const errs = validateJsonSchema(output, params.outputSchema, 'output');
    if (errs.length > 0) {
      throw new Error(`Output schema validation failed: ${errs.join('; ')}`);
    }
  }

  return { output, durationMs: Math.round(performance.now() - started) };
}

/**
 * L3 Brokered Capability Runner:
 * Runs audited JS capability code inside an ephemeral Worker Thread (with empty env, V8 heap limits,
 * and preemptive timeout termination) communicating with HostResourceBroker solely via serialized JSON-RPC.
 */
export async function runBrokeredCapability(params: {
  sourceCode: string;
  input: Record<string, unknown>;
  broker: HostResourceBroker;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  /** Cancellation joins the worker before rejecting with the signal reason. */
  signal?: AbortSignal;
  timeoutMs?: number;
  maxMemoryMb?: number;
}): Promise<{ output: Record<string, unknown>; durationMs: number }> {
  params.signal?.throwIfAborted();
  const audit = auditCapabilitySource(params.sourceCode, 'L3_RELEASE');
  if (!audit.passed) {
    throw new Error(
      `L3 static security audit failed: ${audit.issues.map((i) => `${i.rule}: ${i.message}`).join('; ')}`,
    );
  }
  if (params.inputSchema) {
    const errs = validateJsonSchema(params.input, params.inputSchema, 'input');
    if (errs.length > 0) {
      throw new Error(`Input schema validation failed: ${errs.join('; ')}`);
    }
  }

  const started = performance.now();
  const { timeoutMs, maxMemoryMb } = params.broker.executionLimits(params);

  checkLimits(timeoutMs, maxMemoryMb);
  const secretSyncBuf = new SharedArrayBuffer(64 * 1024);
  const secretCtrl = new Int32Array(secretSyncBuf, 0, 2);
  const secretBytes = new Uint8Array(secretSyncBuf, 8);
  const rawOutput = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(WORKER_BOOTSTRAP, {
      eval: true,
      env: {},
      workerData: {
        sourceCode: params.sourceCode,
        inputJson: JSON.stringify(params.input),
        pure: false,
        secretSyncBuf,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: maxMemoryMb,
      },
    });

    const { finish, settled, track, rpcSignal } = workerDeadline(worker, 'L3 capability', timeoutMs, reject, params.signal);

    async function handleMessage(msg: {
      type: 'rpc' | 'done' | 'secret_sync';
      id?: number;
      name?: string;
      method?: string;
      args?: unknown[];
      ok?: boolean;
      resultJson?: string;
      error?: string;
    }) {
      if (settled()) return;
      if (msg.type === 'secret_sync') {
        let ok = false;
        let payload = '';
        try {
          payload = params.broker.getSecret(String(msg.name ?? ''));
          ok = true;
        } catch (err) {
          payload = err instanceof Error ? err.message : String(err);
        }
        const encoded = Buffer.from(payload, 'utf8');
        if (encoded.length > secretBytes.length) {
          const errBuf = Buffer.from('Secret exceeds sync buffer', 'utf8');
          secretBytes.set(errBuf.subarray(0, secretBytes.length), 0);
          Atomics.store(secretCtrl, 1, Math.min(errBuf.length, secretBytes.length));
          Atomics.store(secretCtrl, 0, 2);
        } else {
          secretBytes.set(encoded, 0);
          Atomics.store(secretCtrl, 1, encoded.length);
          Atomics.store(secretCtrl, 0, ok ? 1 : 2);
        }
        Atomics.notify(secretCtrl, 0, 1);
        return;
      }
      if (msg.type === 'rpc' && typeof msg.id === 'number') {
        try {
          let value: unknown;
          const a = msg.args ?? [];
          if (msg.method === 'fs.read') {
            value = await params.broker.readFile(String(a[0] ?? ''));
          } else if (msg.method === 'fs.write') {
            value = await params.broker.writeFile(String(a[0] ?? ''), String(a[1] ?? ''));
          } else if (msg.method === 'http.fetch') {
            value = await params.broker.httpsFetch(
              String(a[0] ?? ''),
              (a[1] ?? undefined) as Parameters<HostResourceBroker['httpsFetch']>[1],
              rpcSignal,
            );
          } else if (msg.method === 'host.web_fetch') {
            value = await params.broker.webFetch(a[0], rpcSignal);
          } else if (msg.method === 'secret.get') {
            value = params.broker.getSecret(String(a[0] ?? ''));
          } else {
            throw new Error(`Unknown broker RPC method: ${String(msg.method)}`);
          }
          if (!settled()) {
            worker.postMessage({ type: 'rpc_res', id: msg.id, ok: true, value });
          }
        } catch (err) {
          if (!settled()) {
            worker.postMessage({
              type: 'rpc_res',
              id: msg.id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return;
      }

      if (msg.type === 'done') {
        finish(() => {
          if (!msg.ok) {
            reject(workerError(msg.error || 'L3 capability runtime error'));
            return;
          }
          try {
            resolve(JSON.parse(msg.resultJson ?? 'null'));
          } catch (e) {
            reject(new Error(`L3 capability produced non-JSON output: ${String(e)}`));
          }
        });
      }
    }
    worker.on('message', msg => track(handleMessage(msg)));
  });

  if (typeof rawOutput !== 'object' || rawOutput === null || Array.isArray(rawOutput)) {
    throw new Error('L3 capability must return a JSON object');
  }
  const output = rawOutput as Record<string, unknown>;
  if (params.outputSchema) {
    const errs = validateJsonSchema(output, params.outputSchema, 'output');
    if (errs.length > 0) {
      throw new Error(`Output schema validation failed: ${errs.join('; ')}`);
    }
  }
  return { output, durationMs: Math.round(performance.now() - started) };
}
