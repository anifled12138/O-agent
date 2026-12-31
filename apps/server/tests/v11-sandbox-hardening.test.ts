import { getEventListeners } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import https from 'node:https';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';

afterEach(() => { vi.restoreAllMocks(); });

function createBroker(root: string, ...netHttpsHosts: string[]) {
  return new HostResourceBroker('track-v11', root, {
    netHttpsHosts, timeoutMs: 5000, maxMemoryMb: 32,
    secretNames: [], fsReadPaths: [], fsWritePaths: [], trustedCommands: [],
  });
}

it.each([
  '127.0.0.1', '127.255.255.254', '169.254.169.254', '10.0.0.1', '172.16.0.1', '172.31.255.255',
  '192.168.1.1', '100.64.0.1', '100.127.255.255', '0.0.0.0', '0.1.2.3', '[::1]', '[::]',
  '[fe80::1]', '[febf::1]', '[fc00::1]', '[fd00::1]', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]',
  '[::ffff:7f00:1]', '[::ffff:a9fe:a9fe]', 'localhost.', '2130706433',
])('denies an explicitly allowlisted local address %s before DNS or socket creation', async host => {
  const url = new URL('https://' + host);
  const broker = createBroker('.', url.hostname.replace(/^\[|\]$/g, ''));
  const lookup = vi.spyOn(dns, 'lookup').mockRejectedValue(new Error('unexpected DNS'));
  const request = vi.spyOn(https, 'request');
  await expect(broker.httpsFetch(url.href)).rejects.toThrow(/private\/loopback/);
  expect(lookup).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.each(['file:///example', 'data:text/plain,example', 'gopher://example.com', 'http://example.com',
  'https://a:b@example.com'])('denies %s through the worker bridge', async url => {
  const broker = createBroker('.', 'example.com');
  await expect(runBrokeredCapability({
    broker, input: { url }, sourceCode: '(input, broker) => broker.http.fetch(input.url)',
  })).rejects.toThrow(/BrokerDenied:http.fetch/);
  expect(broker.getViolations()).toHaveLength(1);
  expect(JSON.stringify(broker.getViolations())).not.toContain('a:b@');
});

describe.each(['L1', 'L3'])('%s disposal', tier => {
  it.each(['timeout', 'abort', 'exception'])('joins the worker on %s and leaves no artifacts', async mode => {
    const root = await mkdtemp(path.join(tmpdir(), 'v11-worker-'));
    try {
      const terminate = vi.spyOn(Worker.prototype, 'terminate');
      const controller = new AbortController();
      const args = {
        sourceCode: mode === 'exception' ? '() => { throw new Error("guest failure") }' : '() => { for (;;) {} }',
        input: {}, signal: controller.signal, timeoutMs: mode === 'timeout' ? 100 : 5000,
      };
      const result = tier === 'L1' ? runPureFragment(args)
        : runBrokeredCapability({ ...args, broker: createBroker(root) });
      if (mode === 'abort') controller.abort();
      await expect(result).rejects.toMatchObject(mode === 'abort' ? { name: 'AbortError' }
        : { code: mode === 'timeout' ? 'ERR_WORKER_TIMEOUT' : 'ERR_WORKER_RUNTIME' });
      expect(terminate).toHaveBeenCalledTimes(1);
      expect(terminate.mock.contexts[0]).toMatchObject({ threadId: -1 });
      expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not start a worker for a pre-aborted signal', async () => {
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const args = { sourceCode: '() => ({})', input: {}, signal: AbortSignal.abort() };
    await expect(tier === 'L1' ? runPureFragment(args)
      : runBrokeredCapability({ ...args, broker: createBroker('.') })).rejects.toMatchObject({ name: 'AbortError' });
    expect(terminate).not.toHaveBeenCalled();
  });
});

it('aborts an active L3 lookup without opening a socket on late resolution', async () => {
  const controller = new AbortController();
  const request = vi.spyOn(https, 'request');
  const resolver: { lookup(host: string, opts: { all: true }): Promise<{ address: string; family: number }[]> } = dns;
  let release!: () => void;
  vi.spyOn(resolver, 'lookup').mockImplementation(() => new Promise(resolve => {
    release = () => resolve([{ address: '8.8.8.8', family: 4 }]);
    queueMicrotask(() => controller.abort());
  }));
  await expect(runBrokeredCapability({
    input: {}, signal: controller.signal, broker: createBroker('.', 'one.example'),
    sourceCode: '(_, broker) => broker.http.fetch("https://one.example/")',
  })).rejects.toMatchObject({ name: 'AbortError' });
  release();
  await new Promise(resolve => setImmediate(resolve));
  expect(request).not.toHaveBeenCalled();
});
