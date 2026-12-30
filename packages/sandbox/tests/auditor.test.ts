import { describe, expect, it } from 'vitest';
import { auditCapabilitySource, runPureFragment } from '../src/index.js';

type Tier = Parameters<typeof auditCapabilitySource>[1];

function expectBlocked(source: string, rule: string, tier: Tier = 'L3_RELEASE', line = 1) {
  const audit = auditCapabilitySource(source, tier);
  expect(audit.passed).toBe(false);
  expect(audit.issues).toContainEqual(expect.objectContaining({ rule, line, severity: 'error' }));
}

describe('capability source audit', () => {
  it('accepts pure functions and ignores comments, labels, regexes and literal text', async () => {
    const sourceCode = `input => {
      // fs.readFile("path"); eval(
      /* process.env, child_process, Math.random(), fetch() */
      const message = 'process.env is blocked; fs.readFile eval(';
      return { process: message, fs: 'fs', sum: Math.max(1, input.n), match: /require/.test('require') };
    }`;
    expect(auditCapabilitySource(sourceCode, 'L1_FRAGMENT')).toMatchObject({ passed: true, issues: [] });
    const result = await runPureFragment({ sourceCode, input: { n: 4 } });
    expect(result.output).toEqual({
      process: 'process.env is blocked; fs.readFile eval(', fs: 'fs', sum: 4, match: true,
    });
  });

  it.each([
    `async (input, broker) => {
      const data = await broker.fs.read(input.path);
      await broker.fs.write(input.out, data);
      return broker.http.fetch(broker.settings.url, { headers: { key: broker.secret.get('key') } });
    }`,
    'function (input, broker) { return broker["fs"].read(input.path) }',
    'export default (input, broker) => ({ v: broker?.settings?.limit, url: input.http })',
    `const label = "require('fs')"; console.log(label, "node:fs", "child_process");`,
    'const k = "constructor"; { const k = "safe"; obj[k] }',
    'const k = "constructor"; function read(k) { return obj[k] }',
    'const key = "env"; obj[key];',
    'function local(process, require, Object) { return process.env + require("fs") + Object.getPrototypeOf() }',
  ])('allows broker or ordinary data usage: %s', source => {
    expect(auditCapabilitySource(source, 'L3_RELEASE')).toMatchObject({ passed: true, issues: [] });
  });

  it.each([
    ["globalThis['proc' + 'ess']", 'no-process-env'],
    ["globalThis[`ev${'al'}`]", 'no-eval'],
    ['globalThis.Function', 'no-eval'],
    ['global.process', 'no-process-env'],
    ['self[`process`]', 'no-process-env'],
    ['window.eval', 'no-eval'],
    ['const g = globalThis; g?.["process"]', 'no-process-env'],
    ['const {process: proc} = globalThis', 'no-process-env'],
    ['let proc; ({process: proc} = globalThis)', 'no-process-env'],
    ['process["env"]', 'no-process-env'],
    ['process.mainModule', 'no-process-env'],
    ['input => ({ value: `text ${process.env}` })', 'no-process-env'],
    ['eval("1")', 'no-eval'],
    ['Function("return 1")', 'no-eval'],
    ['new Function("return 1")', 'no-eval'],
    ["Reflect.construct(Function, ['return 1'])", 'no-eval'],
    ["([]['constructor']['constructor']('return process'))()", 'no-proto-pollution'],
    ['x.constructor.constructor', 'no-proto-pollution'],
    ["const k = '__pro' + 'to__'; obj[k]", 'no-proto-pollution'],
    ['const a = "con"; const b = `${a}str`; obj[(b + "uctor")]', 'no-proto-pollution'],
    ['const k = "safe"; { const k = "__proto__"; obj[k] }', 'no-proto-pollution'],
    ['const { constructor: ctor } = obj', 'no-proto-pollution'],
    ['({ __proto__: null })', 'no-proto-pollution'],
    ['let obj; obj = Object; obj[input.key]', 'no-proto-pollution'],
    ['var ref = Reflect; ref.apply(fn, {}, [])', 'no-proto-pollution'],
    ['Object.getOwnPropertyDescriptors(input)', 'no-proto-pollution'],
    ['Object.defineProperty(input, "x", {})', 'no-proto-pollution'],
    ['Reflect.getPrototypeOf(input)', 'no-proto-pollution'],
    ['Object.setPrototypeOf(obj, null)', 'no-proto-pollution'],
    ['Reflect["setPrototypeOf"](obj, null)', 'no-proto-pollution'],
    ['Reflect.get(obj, "constructor")', 'no-proto-pollution'],
    ['fs.readFile("x")', 'no-direct-fs'],
    ['http.request(url)', 'no-direct-net'],
    ['https.get(url)', 'no-direct-net'],
    ['net.connect(opts)', 'no-direct-net'],
    ['child_process.exec(cmd)', 'no-child-process'],
    ['require(input.module)', 'no-require'],
    ['module.require(input.module)', 'no-require'],
    ['require("node:" + "fs/promises")', 'no-direct-fs'],
    ['const m = "child_" + "process"; require(m)', 'no-child-process'],
    ['import("node:fs")', 'no-import-meta'],
    ['import("node:fs")', 'no-direct-fs'],
    ['import(input.module)', 'no-import-meta'],
    ['import foo from "other"', 'no-import-meta'],
    ['import "node:tls"', 'no-direct-net'],
    ['export * from "node:vm"', 'no-import-meta'],
    ['import.meta.url', 'no-import-meta'],
  ])('rejects %s under %s', (source, rule) => {
    expectBlocked(source, rule);
  });

  it.each([
    'fs', 'child_process', 'net', 'dgram', 'http', 'https', 'http2', 'tls', 'vm',
    'worker_threads', 'module', 'os', 'inspector', 'cluster', 'unrelated-package',
  ])('rejects every module loader for %s', name => {
    expectBlocked(`require('${name}')`, 'no-require');
    expectBlocked(`import('${name}')`, 'no-import-meta');
    expectBlocked(`import '${name}'`, 'no-import-meta');
  });

  it.each([
    ['fetch(url)', 'l1-no-fetch'],
    ['broker.http.fetch(url)', 'l1-no-fetch'],
    ['new XMLHttpRequest()', 'l1-no-fetch'],
    ['new WebSocket(url)', 'l1-no-fetch'],
    ['globalThis["fetch"](url)', 'l1-no-fetch'],
    ['Math.random()', 'l1-no-nondeterminism'],
    ['Date.now()', 'l1-no-nondeterminism'],
    ['new Date()', 'l1-no-nondeterminism'],
    ['performance.timeOrigin', 'l1-no-nondeterminism'],
    ['Atomics.waitAsync(x, 0, 0)', 'l1-no-wait'],
    ['performance.now()', 'l1-no-nondeterminism'],
    ['crypto.randomUUID()', 'l1-no-nondeterminism'],
    ['crypto.getRandomValues(buf)', 'l1-no-nondeterminism'],
    ['crypto.randomBytes(4)', 'l1-no-nondeterminism'],
    ['globalThis.Math["ran" + "dom"]()', 'l1-no-nondeterminism'],
  ])('restricts %s only at L1', (source, rule) => {
    expectBlocked(source, rule, 'L1_FRAGMENT');
    for (const tier of ['L2_CAPSULE', 'L3_RELEASE'] as const) {
      expect(auditCapabilitySource(source, tier).issues).toEqual([]);
    }
  });

  it('reports original one-based source lines in both parse modes', () => {
    expectBlocked('input => {\r\n  return process.env;\r\n}', 'no-process-env', 'L1_FRAGMENT', 2);
    expectBlocked('// heading\nconst x = 1;\nimport "fs"', 'no-direct-fs', 'L3_RELEASE', 3);
    expectBlocked('input => {\n  const x = ;\n}', 'syntax-error', 'L3_RELEASE', 2);
    expectBlocked('const a = 1;\nconst b: string = "x";', 'syntax-error', 'L3_RELEASE', 2);
  });

  it('enforces the inclusive 256 KiB limit in UTF-8 before parsing', () => {
    const source = '//' + 'é'.repeat(128 * 1024 - 1);
    expect(auditCapabilitySource(source, 'L1_FRAGMENT').passed).toBe(true);
    expect(auditCapabilitySource(source + 'a', 'L1_FRAGMENT')).toMatchObject({
      passed: false, issues: [{ severity: 'error', rule: 'max-source-size' }],
    });
  });

  it('stops rejected code before the worker runs', async () => {
    await expect(runPureFragment({ sourceCode: '() => ({ x: Date.now() })', input: {} }))
      .rejects.toThrow(/static security audit failed: l1-no-nondeterminism/);
  });
});
