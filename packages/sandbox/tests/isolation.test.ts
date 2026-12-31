import dns from 'node:dns/promises';
import http from 'node:http';
import { Readable } from 'node:stream';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertPublicUrl, createWebFetchPlugin, Microkernel, type WebFetchConfig } from '@harness/kernel';
import type { PermissionManifest } from '@harness/protocol';
import { auditCapabilitySource, HostResourceBroker, runBrokeredCapability, runPureFragment } from '../src/index.js';

describe('A: L1 static policy', () => {
  it.each([
    ['import(input.name)', 'no-import-meta'],
    ['import("node:fs")', 'no-direct-fs'],
    ['globalThis[input.key]', 'l1-no-global'],
    ['this["globalThis"]', 'l1-no-global'],
    ['globalThis["process"]', 'no-process-env'],
    ['self["eval"]', 'no-eval'],
    ['window["Function"]', 'no-eval'],
    ['Reflect.get(input, "key")', 'l1-no-reflection'],
    ['Reflect["get"](input, input.key)', 'l1-no-reflection'],
    ['const r = Reflect; r.get(input, "key")', 'l1-no-reflection'],
    ['new Proxy(input, {})', 'l1-no-reflection'],
    ['Proxy.revocable(input, {})', 'l1-no-reflection'],
    ['with (input) { value }', 'l1-no-with'],
    ['Object.getOwnPropertyDescriptor(globalThis, input.key)', 'l1-no-reflection'],
    ['const g = self; Object["getOwnPropertyDescriptor"](g, "x")', 'l1-no-reflection'],
    ['(0, eval)', 'no-eval'],
    ['const indirect = eval; indirect', 'no-eval'],
    ['globalThis[`process`]', 'no-process-env'],
    ['globalThis[`ev${"al"}`]', 'no-eval'],
    ['const end = "tion"; globalThis[`Func${end}`]', 'no-eval'],
    ['pr\\u006fcess', 'no-process-env'],
    ['\\u0065val', 'no-eval'],
    ['\\u0046unction', 'no-eval'],
    ['input.__proto__ = null', 'no-proto-pollution'],
    ['input["__proto__"] = {}', 'no-proto-pollution'],
    ['input.constructor.prototype.flag = true', 'no-proto-pollution'],
    ['Atomics.wait(input, 0, 0)', 'l1-no-wait'],
    ['const {wait: pause} = Atomics; pause', 'l1-no-wait'],
  ])('rejects %s with %s', (source, rule) => {
    const result = auditCapabilitySource(source, 'L1_FRAGMENT');
    expect(result.passed).toBe(false);
    expect(result.issues).toContainEqual(expect.objectContaining({ severity: 'error', rule, line: 1 }));
  });

  it('allows ordinary data labels, descriptors and dynamic data keys', () => {
    const source = 'x => ({ process: x[x.key], Proxy: Object.getOwnPropertyDescriptor(x, "value") })';
    expect(auditCapabilitySource(source, 'L1_FRAGMENT')).toMatchObject({ passed: true, issues: [] });
  });

  it.each([
    'git-pr-review-helper', 'service-health-monitor', 'service-health-monitor-v1.1.0', 'vision-ocr-profile-helper',
  ])('accepts every declared tool in the official %s bundle', async name => {
    const base = new URL('../../../examples/plugin-bundles/' + name + '/', import.meta.url);
    const manifest: { tools: { entry: string }[] } = JSON.parse(await readFile(new URL('plugin.json', base), 'utf8'));
    expect(manifest.tools.length).toBeGreaterThan(0);
    for (const tool of manifest.tools) {
      const source = await readFile(new URL(tool.entry, base), 'utf8');
      expect(auditCapabilitySource(source, 'L1_FRAGMENT')).toMatchObject({ passed: true, issues: [] });
    }
  });
});

const grants: PermissionManifest = {
  fsReadPaths: ['public', 'readonly'], fsWritePaths: ['public'], secretNames: ['declared'],
  netHttpsHosts: [], trustedCommands: [], timeoutMs: 3000, maxMemoryMb: 32,
};

describe.each(['L1', 'L3'])('B: %s worker lifecycle', tier => {
  async function run(sourceCode: string, timeoutMs = 5000, maxMemoryMb = 32) {
    const params = { input: { n: 41 }, sourceCode, timeoutMs, maxMemoryMb };
    if (tier === 'L1') return runPureFragment(params);
    return runBrokeredCapability({ ...params, broker: new HostResourceBroker('test', '.', grants) });
  }

  it('blocks mutable constructor access during audit and runtime string generation through data keys', async () => {
    await expect(run("() => { let c='con'+'structor'; return Object[c]('return process')() }"))
      .rejects.toThrow(/no-proto-pollution/);
    // Dynamic data access passes audit. The guest Function must still reject compilation.
    await expect(run("x => { const k=['con',x.n === 41 ? 'structor' : ''].join(''); return x[k][k]('return process')() }"))
      .rejects.toThrow(/code generation/i);
  });

  async function verifyRecovery() {
    expect((await run('x => ({ answer: x.n + 1 })')).output).toEqual({ answer: 42 });
  }

  it('terminates an unbounded loop at the worker deadline and recovers', async () => {
    const timeoutMs = 250;
    const started = performance.now();
    await expect(run('() => { while (true) {} }', timeoutMs)).rejects.toMatchObject({
      code: 'ERR_WORKER_TIMEOUT', message: expect.stringContaining(timeoutMs + 'ms'),
    });
    // Allow scheduler and teardown latency on busy CI hosts.
    expect(performance.now() - started).toBeLessThan(timeoutMs + 1500);
    await verifyRecovery();
  });

  it.each([
    ['recursion', 'function recurse() { return recurse() }', /call stack/i],
    ['invalid array size', '() => new Array(4294967296)', /array length/i],
  ] as const)('reports %s as a runtime failure and recovers', async (_, source, message) => {
    await expect(run(source)).rejects.toMatchObject({ code: 'ERR_WORKER_RUNTIME', message: expect.stringMatching(message) });
    await verifyRecovery();
  });

  it('enforces the V8 old-generation quota and recovers', async () => {
    // Bound the fixture even if the heap limit is accidentally removed.
    const source = `() => {
      const retained = [];
      for (let i = 0; i < 512; i++) retained.push(new Array(16384).fill(i));
      return { count: retained.length };
    }`;
    await expect(run(source, 5000, 16)).rejects.toMatchObject({ code: 'ERR_WORKER_OUT_OF_MEMORY' });
    await verifyRecovery();
  });
});

describe('C: broker grants', () => {
  let root: string;
  let broker: HostResourceBroker;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'broker-scope-'));
    for (const dir of ['public', 'public-other', 'readonly']) {
      await mkdir(path.join(root, dir));
      await writeFile(path.join(root, dir, 'item'), dir);
    }
    broker = new HostResourceBroker('fixture', root, grants, new Map([['declared', 'allowed'], ['other', 'private']]));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  async function denied(resource: 'fs.read' | 'fs.write', target: string) {
    const action = resource === 'fs.read' ? broker.readFile(target) : broker.writeFile(target, 'changed');
    await expect(action).rejects.toThrow('[BrokerDenied:' + resource + ']');
    expect(broker.getViolations()).toEqual([expect.objectContaining({ capabilityId: 'fixture', resource, target })]);
    for (const dir of ['public-other', 'readonly']) {
      expect(await readdir(path.join(root, dir))).toEqual(['item']);
      expect(await readFile(path.join(root, dir, 'item'), 'utf8')).toBe(dir);
    }
  }

  it.each([
    ['fs.read', '../outside'],
    ['fs.read', 'public/../public-other/item'],
    ['fs.write', 'public/../public-other/new'],
    ['fs.read', 'public-other/item'],
    ['fs.read', 'public/item\0'],
    ['fs.write', 'public/new\0'],
    ['fs.write', 'readonly/item'],
  ] as const)('denies %s for %s', denied);

  it.each(['fs.read', 'fs.write'] as const)('denies absolute %s outside the grant', async resource => {
    await denied(resource, path.join(root, 'public-other', 'item'));
  });

  it.each([
    ['fs.read', 'dir', 'link/item'], ['fs.write', 'dir', 'link/new'],
    ['fs.read', 'file', 'link'], ['fs.write', 'file', 'link'],
  ] as const)('denies %s via a %s link', async (resource, kind, relative) => {
    const target = path.join(root, 'public-other', kind === 'file' ? 'item' : '');
    const type = kind === 'dir' && process.platform === 'win32' ? 'junction' : kind;
    await symlink(target, path.join(root, 'public', 'link'), type);
    await denied(resource, 'public/' + relative);
  });

  it('filters the worker snapshot and records ungranted secret requests without values', () => {
    expect(broker.getDeclaredSecretsSnapshot()).toEqual({ declared: 'allowed' });
    expect(() => broker.getSecret('other')).toThrow('[BrokerDenied:secret.get]');
    expect(broker.getViolations()).toEqual([expect.objectContaining({ resource: 'secret.get', target: 'other' })]);
    expect(JSON.stringify(broker.getViolations())).not.toContain('private');
  });

  it('reads only requested names via the async broker', async () => {
    const snapshot = vi.spyOn(broker, 'getDeclaredSecretsSnapshot');
    const result = await runBrokeredCapability({
      broker, input: {}, sourceCode: 'async (_, broker) => ({ key: await broker.secret.get("declared") })',
    });
    expect(result.output).toEqual({ key: 'allowed' });
    expect(snapshot).not.toHaveBeenCalled();
    expect(broker.getSecretReads()).toEqual(['declared']);
  });

  it('persists allowed writes and keeps read-only data readable', async () => {
    await broker.writeFile('public/new', 'updated');
    expect(await readFile(path.join(root, 'public', 'new'), 'utf8')).toBe('updated');
    expect(await broker.readFile('readonly/item')).toBe('readonly');
    expect(broker.getViolations()).toEqual([]);
  });
});

describe('D: public URL and redirect policy', () => {
  const blocked = [
    'file:///example', 'data:text/plain,example', 'gopher://example.org',
    ...[
      '127.0.0.1', 'localhost', 'localhost.', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.1.1',
      '169.254.169.254', '[::1]', '[fc00::1]', '[fe80::1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]',
    ].map(host => 'http://' + host + '/'),
  ];
  const resolver: { lookup(host: string, opts: { all: true }): Promise<{ address: string; family: number }[]> } = dns;
  const transport: {
    request(options: http.RequestOptions, receive: (res: http.IncomingMessage) => void):
      Pick<http.ClientRequest, 'on' | 'end'>;
  } = http;

  // Exercise the real plugin, redirect loop and pinned transport without opening a socket.
  function responses(...locations: (string | null)[]) {
    vi.spyOn(resolver, 'lookup').mockImplementation(async host => [
      { address: host === 'internal.example' ? '10.0.0.5' : '8.8.8.8', family: 4 },
    ]);
    return vi.spyOn(transport, 'request').mockImplementation((_opts, receive) => {
      const location = locations.shift();
      const result = Object.assign(Readable.from([], { objectMode: false }), {
        statusCode: location === undefined ? 200 : 302, headers: location ? { location } : {},
      });
      receive(result as http.IncomingMessage);
      return { on: vi.fn(), end: vi.fn() };
    });
  }

  async function fetchPage(config: WebFetchConfig = { mode: 'direct' }) {
    const kernel = new Microkernel('test');
    await kernel.mountPlugin(createWebFetchPlugin(() => config));
    const lease = kernel.acquireLease();
    try {
      return await lease.invoke('web_fetch', { url: 'http://public.example/start' }, {
        runtimeId: 'test', taskId: 't', toolCallId: 'call', nodeId: 'n', workspaceDir: '.',
      });
    } finally {
      await lease.release();
      await kernel.shutdown();
    }
  }

  afterEach(() => { vi.restoreAllMocks(); });

  it.each(blocked)('rejects %s both directly and before following a 302', async url => {
    const request = responses(url);
    const reason = url.startsWith('http:') ? /安全拦截/ : /http\/https/;
    await expect(assertPublicUrl(url)).rejects.toThrow(reason);
    expect(resolver.lookup).not.toHaveBeenCalled();
    await expect(fetchPage()).rejects.toThrow(reason);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({ hostname: '8.8.8.8', path: '/start' });
  });

  it('rechecks DNS on a later hop before connecting', async () => {
    const request = responses('/first', '//internal.example/second');
    await expect(fetchPage()).rejects.toThrow(/安全拦截/);
    expect(request.mock.calls.map(([options]) => options.path)).toEqual(['/start', '/first']);
  });

  it('follows relative public redirects and reports the final URL', async () => {
    const request = responses('/next?view=1');
    expect((await fetchPage()).output).toMatchObject({ status: 200, url: 'http://public.example/next?view=1' });
    expect(request.mock.calls.map(([options]) => options.path)).toEqual(['/start', '/next?view=1']);
  });

  it('stops after five redirects', async () => {
    const request = responses(...Array<string>(6).fill('/again'));
    await expect(fetchPage()).rejects.toThrow(/重定向次数超过 5/);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('stops when a 302 has no Location', async () => {
    const request = responses(null);
    await expect(fetchPage()).rejects.toThrow(/Location/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('disables automatic redirects on the authenticated provider request', async () => {
    const direct = responses();
    const provider = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('redirect refused'));
    await expect(fetchPage({ mode: 'deepseek', deepseekApiKey: 'fixture' })).rejects.toThrow('redirect refused');
    expect(provider).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'error' }));
    expect(direct).not.toHaveBeenCalled();
  });
});
