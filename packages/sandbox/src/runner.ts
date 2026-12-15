import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import type { JsonSchema } from '@harness/protocol';
import { auditCapabilitySource } from './auditor.js';
import type { HostResourceBroker } from './broker.js';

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
  parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
}
`;

/**
 * L1 Pure-Function Sandbox:
 * Runs in an ephemeral Worker Thread + frozen VM context with ZERO FS/Net/Env/Random/Time access,
 * hard memory limit, timeout termination, and strict JSON Schema validation.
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

    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error(`L1 fragment timed out after ${timeoutMs}ms`));
    }, timeoutMs + 200);

    worker.on('message', (msg: { ok: boolean; resultJson?: string; error?: string }) => {
      clearTimeout(timer);
      void worker.terminate();
      if (!msg.ok) {
        reject(new Error(`L1 fragment runtime error: ${msg.error}`));
        return;
      }
      try {
        resolve(JSON.parse(msg.resultJson ?? 'null'));
      } catch (e) {
        reject(new Error(`L1 fragment produced non-JSON output: ${String(e)}`));
      }
    });

    worker.on('error', (err) => {
      clearTimeout(timer);
      void worker.terminate();
      reject(err);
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
 * Runs audited JS capability code inside a strict VM context whose ONLY external I/O
 * surface is the Zero-Trust HostResourceBroker (fs / https / secret).
 */
export async function runBrokeredCapability(params: {
  sourceCode: string;
  input: Record<string, unknown>;
  broker: HostResourceBroker;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  timeoutMs?: number;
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
  const frozenBroker = Object.freeze({
    fs: Object.freeze({
      read: (p: string) => params.broker.readFile(p),
      write: (p: string, c: string) => params.broker.writeFile(p, c),
    }),
    http: Object.freeze({
      fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
        params.broker.httpsFetch(url, init),
    }),
    secret: Object.freeze({
      get: (name: string) => params.broker.getSecret(name),
    }),
  });

  const sandbox = Object.create(null) as Record<string, unknown>;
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
  sandbox.input = JSON.parse(JSON.stringify(params.input));
  sandbox.broker = frozenBroker;

  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  const fn = vm.runInContext(`"use strict";\n(${params.sourceCode})`, ctx, { timeout: 1000 });
  if (typeof fn !== 'function') {
    throw new Error('Capability source must evaluate to a function (input, broker) => output');
  }

  const result = await Promise.race([
    Promise.resolve((fn as (i: unknown, b: unknown) => Promise<unknown>)(sandbox.input, frozenBroker)),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`L3 capability timed out after ${timeoutMs}ms`)), timeoutMs),
    ),
  ]);

  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error('L3 capability must return a JSON object');
  }
  const output = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
  if (params.outputSchema) {
    const errs = validateJsonSchema(output, params.outputSchema, 'output');
    if (errs.length > 0) {
      throw new Error(`Output schema validation failed: ${errs.join('; ')}`);
    }
  }
  return { output, durationMs: Math.round(performance.now() - started) };
}
