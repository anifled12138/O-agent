import { afterEach, expect, it, vi } from 'vitest';
import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import https from 'node:https';
import type { IncomingMessage, ClientRequest } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { auditCapabilitySource, HostResourceBroker, isPrivateIp } from '../src/index.js';

afterEach(() => { vi.restoreAllMocks(); });

const resolver: { lookup(host: string, opts: { all: true }): Promise<LookupAddress[]> } = dns;
const transport: {
  request(opts: https.RequestOptions, callback: (res: IncomingMessage) => void): Pick<ClientRequest, 'on' | 'end'>;
} = https;
const publicAnswer = { address: '8.8.8.8', family: 4 };
function fixture(...locations: string[]) {
  const lookup = vi.spyOn(resolver, 'lookup').mockResolvedValue([publicAnswer]);
  const request = vi.spyOn(transport, 'request').mockImplementation((_opts, receive) => {
    const location = locations.shift();
    const response = Object.assign(Readable.from([gzipSync('hello')], { objectMode: false }), {
      statusCode: location ? 302 : 200,
      headers: location ? { location } : { 'content-encoding': 'gzip' },
    });
    receive(response as IncomingMessage);
    return { on: vi.fn(), end: vi.fn() };
  });
  const broker = new HostResourceBroker('fixture', '.', {
    netHttpsHosts: ['one.example', 'two.example', '169.254.169.254', '::ffff:7f00:1'],
    fsReadPaths: [], fsWritePaths: [], trustedCommands: [], secretNames: [], timeoutMs: 3000, maxMemoryMb: 32,
  });
  return { lookup, request, broker };
}

it.each([
  'https://other.example/', 'https://169.254.169.254/', '//[::ffff:127.0.0.1]/',
  'https://a:b@two.example/', 'http://two.example/', 'file:///local', '/start#fragment',
])('stops before opening a second socket for %s', async location => {
  const { broker, request, lookup } = fixture(location);
  await expect(broker.httpsFetch('https://one.example/start')).rejects.toThrow(/BrokerDenied/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(broker.getViolations()).toHaveLength(1);
});

it.each(['::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:0001', '198.51.100.1', '203.0.113.1',
  '192.88.99.1', '2001:0db8::1', '3fff::1', '::ffff:198.51.100.2', 'fe80::1%eth0'])(
  'rejects mixed answers containing %s after a relative redirect', async address => {
    expect(isPrivateIp(address)).toBe(true);
    const { broker, request, lookup } = fixture('/second');
    lookup.mockResolvedValueOnce([publicAnswer]).mockResolvedValueOnce([
      publicAnswer, { address, family: address.includes(':') ? 6 : 4 },
    ]);
    await expect(broker.httpsFetch('https://one.example')).rejects.toThrow(/non-public/);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
  });

it('bounds unique redirects using the Fetch redirect count', async () => {
  const { broker, request } = fixture(...Array.from({ length: 21 }, (_, i) => '/' + i));
  await expect(broker.httpsFetch('https://one.example')).rejects.toThrow(/limit/);
  expect(request).toHaveBeenCalledTimes(21);
});

it('destroys an unfinished response when the broker request is cancelled', async () => {
  const { broker, request } = fixture();
  const controller = new AbortController();
  const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
  request.mockImplementationOnce((_opts, receive) => {
    receive(response as unknown as IncomingMessage);
    setImmediate(() => controller.abort());
    return { on: vi.fn(), end: vi.fn() };
  });
  await expect(broker.httpsFetch('https://one.example', {}, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(response.destroyed).toBe(true);
});

it('pins each destination, strips cross-origin secrets and reads the decoded response', async () => {
  const { broker, request, lookup } = fixture('/same', '//two.example/end');
  const result = await broker.httpsFetch('https://one.example', {
    method: 'POST', body: 'original', headers: { Authorization: 'secret', 'X-Api-Key': 'key' },
  });
  expect(result).toEqual({ status: 200, body: 'hello', totalBytes: 5, truncated: false });
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[1][0]).toMatchObject({ method: 'GET', path: '/same', headers: { authorization: 'secret' } });
  const last = request.mock.calls[2][0];
  expect(last).toMatchObject({ hostname: '8.8.8.8', servername: 'two.example', agent: false, path: '/end' });
  expect(last.headers).toEqual({ host: 'two.example', 'accept-encoding': 'gzip, deflate, br' });
});

it.each([
  "x => x[['con', 'structor'].join('')]",
  "x => x[(0, 'constructor')]",
  "x => Object.getOwnPropertyDescriptor(x, 'proto' + 'type')",
  "() => (0, globalThis)['ev' + 'al']",
])('audits computed access in both tiers: %s', source => {
  for (const tier of ['L1_FRAGMENT', 'L3_RELEASE'] as const) {
    expect(auditCapabilitySource(source, tier).passed).toBe(false);
  }
});
