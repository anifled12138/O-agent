import { Worker } from 'node:worker_threads';
import type { JsonSchema } from '@harness/protocol';
import { auditCapabilitySource } from './auditor.js';
import type { HostResourceBroker } from './broker.js';

function workerError(message: string, timeout = false) {
  return Object.assign(new Error(message), { code: timeout ? 'ERR_WORKER_TIMEOUT' : 'ERR_WORKER_RUNTIME' });
}

function workerDeadline(worker: Worker, label: string, timeoutMs: number, reject: (error: Error) => void) {
  let settled = false;
  const finish = (deliver: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // Do not release the caller until the worker has actually exited.
    void worker.terminate().then(deliver).catch(reject);
  };
  const timer = setTimeout(() => {
    finish(() => reject(workerError(`${label} timed out after ${timeoutMs}ms`, true)));
  }, timeoutMs);
  worker.on('error', (error) => finish(() => reject(error)));
  worker.on('exit', (code) => {
    finish(() => reject(workerError(`${label} worker exited unexpectedly (code=${code})`)));
  });
  return { finish, settled: () => settled };
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  pathLabel = '$',
): string[] {
  const errors: string[] = [];
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return [`${pathLabel} expected object`];
    }
    const obj = value as Record<string, unknown>;
    for (const req of schema.required ?? []) {
      if (obj[req] === undefined) {
        errors.push(`${pathLabel}.${req} is required`);
      }
    }
    for (const [k, propSchema] of Object.entries(schema.properties ?? {})) {
      if (obj[k] !== undefined) {
        errors.push(...validateJsonSchema(obj[k], propSchema, `${pathLabel}.${k}`));
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      return [`${pathLabel} expected array`];
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        errors.push(...validateJsonSchema(item, schema.items!, `${pathLabel}[${idx}]`));
      });
    }
  } else if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      errors.push(`${pathLabel} expected integer`);
    }
  } else if (typeof value !== schema.type) {
    errors.push(`${pathLabel} expected ${schema.type}, got ${typeof value}`);
  }
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    errors.push(`${pathLabel} must be one of ${JSON.stringify(schema.enum)}`);
  }
  return errors;
}

const PURE_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

try {
  const sandbox = Object.create(null);
  sandbox.JSON = JSON;
  sandbox.Math = Object.freeze({
    abs: Math.abs, ceil: Math.ceil, floor: Math.floor, round: Math.round,
    max: Math.max, min: Math.min, pow: Math.pow, sqrt: Math.sqrt, trunc: Math.trunc,
    PI: Math.PI, E: Math.E
  });
  sandbox.Array = Array;
  sandbox.Object = Object;
  sandbox.String = String;
  sandbox.Number = Number;
  sandbox.Boolean = Boolean;
  sandbox.RegExp = RegExp;
  sandbox.Map = Map;
  sandbox.Set = Set;
  sandbox.Error = Error;
  sandbox.input = JSON.parse(workerData.inputJson);

  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });
  const wrapped = '"use strict";\\n(' + workerData.sourceCode + ')(input)';
  const result = vm.runInContext(wrapped, ctx, { timeout: workerData.timeoutMs });
  parentPort.postMessage({ ok: true, resultJson: JSON.stringify(result ?? null) });
} catch (err) {
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err),
    timeout: err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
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
  timeoutMs?: number;
  maxMemoryMb?: number;
}): Promise<{ output: Record<string, unknown>; durationMs: number }> {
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
  const timeoutMs = Math.min(params.timeoutMs ?? 3000, 15000);
  const maxMemoryMb = Math.min(params.maxMemoryMb ?? 64, 256);

  const rawOutput = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(PURE_WORKER_BOOTSTRAP, {
      eval: true,
      env: {},
      workerData: {
        sourceCode: params.sourceCode,
        inputJson: JSON.stringify(params.input),
        timeoutMs,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: maxMemoryMb,
        maxYoungGenerationSizeMb: Math.max(8, Math.floor(maxMemoryMb / 4)),
      },
    });

    const { finish } = workerDeadline(worker, 'L1 fragment', timeoutMs, reject);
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

const BROKERED_WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

let rpcSeq = 0;
const pendingRpc = new Map();

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'rpc_res') return;
  const entry = pendingRpc.get(msg.id);
  if (!entry) return;
  pendingRpc.delete(msg.id);
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(new Error(msg.error || 'Broker RPC failed'));
});

function callBroker(method, args) {
  return new Promise((resolve, reject) => {
    const id = ++rpcSeq;
    pendingRpc.set(id, { resolve, reject });
    parentPort.postMessage({ type: 'rpc', id, method, args });
  });
}

(async () => {
  try {
    const frozenBroker = Object.freeze({
      fs: Object.freeze({
        read: (p) => callBroker('fs.read', [String(p)]),
        write: (p, c) => callBroker('fs.write', [String(p), String(c)]),
      }),
      http: Object.freeze({
        fetch: (url, init) => callBroker('http.fetch', [String(url), init ?? undefined]),
      }),
      secret: Object.freeze({
        get: (name) => {
          const key = String(name);
          if (Object.prototype.hasOwnProperty.call(workerData.allowedSecrets, key)) {
            return workerData.allowedSecrets[key];
          }
          parentPort.postMessage({ type: 'secret_denied', name: key });
          throw new Error('[BrokerDenied:secret.get] Secret "' + key + '" is not declared in manifest secretNames');
        },
      }),
    });

    const sandbox = Object.create(null);
    sandbox.JSON = JSON;
    sandbox.Math = Math;
    sandbox.Array = Array;
    sandbox.Object = Object;
    sandbox.String = String;
    sandbox.Number = Number;
    sandbox.Boolean = Boolean;
    sandbox.RegExp = RegExp;
    sandbox.Map = Map;
    sandbox.Set = Set;
    sandbox.Promise = Promise;
    sandbox.Error = Error;
    sandbox.input = JSON.parse(workerData.inputJson);
    sandbox.broker = frozenBroker;

    const ctx = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    const fn = vm.runInContext('"use strict";\\n(' + workerData.sourceCode + ')', ctx, { timeout: 1000 });
    if (typeof fn !== 'function') {
      throw new Error('Capability source must evaluate to a function (input, broker) => output');
    }
    const result = await Promise.resolve(fn(sandbox.input, frozenBroker));
    parentPort.postMessage({ type: 'done', ok: true, resultJson: JSON.stringify(result ?? null) });
  } catch (err) {
    parentPort.postMessage({ type: 'done', ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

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
  timeoutMs?: number;
  maxMemoryMb?: number;
}): Promise<{ output: Record<string, unknown>; durationMs: number }> {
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
  const timeoutMs = Math.min(params.timeoutMs ?? 10000, 30000);
  const maxMemoryMb = Math.min(params.maxMemoryMb ?? 128, 256);

  const rawOutput = await new Promise<unknown>((resolve, reject) => {
    const worker = new Worker(BROKERED_WORKER_BOOTSTRAP, {
      eval: true,
      env: {},
      workerData: {
        sourceCode: params.sourceCode,
        inputJson: JSON.stringify(params.input),
        allowedSecrets: params.broker.getDeclaredSecretsSnapshot(),
      },
      resourceLimits: {
        maxOldGenerationSizeMb: maxMemoryMb,
        maxYoungGenerationSizeMb: Math.max(8, Math.floor(maxMemoryMb / 4)),
      },
    });

    const { finish, settled } = workerDeadline(worker, 'L3 capability', timeoutMs, reject);

    worker.on('message', async (msg: {
      type: 'rpc' | 'done' | 'secret_denied';
      id?: number;
      method?: string;
      args?: unknown[];
      name?: string;
      ok?: boolean;
      resultJson?: string;
      error?: string;
    }) => {
      if (settled()) return;
      if (msg.type === 'secret_denied') {
        try {
          params.broker.getSecret(String(msg.name ?? ''));
        } catch {
          // Recorded as violation inside HostResourceBroker
        }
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
              a[1] as { method?: string; headers?: Record<string, string>; body?: string } | undefined,
            );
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
    });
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
