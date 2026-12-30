import { it, expect, vi, afterEach } from 'vitest';
import { HostResourceBroker } from '../src/index.js';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import https from 'node:https';
import { pinnedFetch } from '@harness/kernel';

const resolver: { lookup: (name: string, options: { all: true }) => Promise<LookupAddress[]> } = dns;
afterEach(() => {
  vi.restoreAllMocks();
});
it('pins the public answer to the socket and keeps TLS identity', async () => {
  const lookup = vi.spyOn(resolver, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);
  const request = vi.spyOn(https, 'request').mockImplementation(() => {
    throw new Error('stop before network');
  });
  await expect(
    pinnedFetch(new URL('https://example.org/path'), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(500),
    }),
  ).rejects.toThrow(/stop before network/);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toMatchObject({
    hostname: '8.8.8.8',
    servername: 'example.org',
    agent: false,
  });
});
it('rejects mixed DNS answers and undeclared secrets', async () => {
  vi.spyOn(resolver, 'lookup').mockResolvedValue([
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  const request = vi.spyOn(https, 'request');
  const broker = new HostResourceBroker(
    'test',
    '.',
    {
      fsReadPaths: [],
      fsWritePaths: [],
      secretNames: ['one'],
      netHttpsHosts: ['example.org'],
      trustedCommands: [],
      maxMemoryMb: 16,
      timeoutMs: 500,
    },
    new Map([
      ['one', 'test'],
      ['two', 'denied'],
    ]),
  );
  await expect(broker.httpsFetch('https://example.org')).rejects.toThrow(/non-public/);
  expect(request).not.toHaveBeenCalled();
  expect(broker.getViolations()).toMatchObject([{resource:'http.fetch',reason:expect.stringContaining('non-public')}]);
  expect(broker.getDeclaredSecretsSnapshot()).toEqual({ one: 'test' });
  expect(() => broker.getSecret('two')).toThrow();
});
