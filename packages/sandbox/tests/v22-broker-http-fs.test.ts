import { promises as fs } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { HostResourceBroker } from '../src/broker.js';

const url = 'https://8.8.8.8/';
// A one-MiB fixture grant lets the tests exercise the exact manifest boundary.
const maxMemoryMb = 1;
const quota = maxMemoryMb * 1024 ** 2;

function broker(root = '.', grants: string[] = []) {
  return new HostResourceBroker('v22', root, {
    fsReadPaths: grants, fsWritePaths: grants, secretNames: [], trustedCommands: [],
    netHttpsHosts: ['8.8.8.8'], maxMemoryMb,
    timeoutMs: 30_000, // Match the repository's Vitest testTimeout.
  });
}

function respond(bytes: Buffer, encoding: string, type = 'text/plain') {
  const response = Object.assign(Readable.from([bytes], { objectMode: false }), {
    statusCode: 200, headers: { 'content-encoding': encoding, 'content-type': type },
  });
  const request = vi.spyOn(https, 'request').mockImplementation((...args) => {
    const receive = args.at(-1);
    if (typeof receive !== 'function') throw new Error('Expected HTTPS response callback');
    receive(response as IncomingMessage);
    return { on: vi.fn(), end: vi.fn() } as unknown as ReturnType<typeof https.request>;
  });
  return { response, request };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('broker HTTP response decoding', () => {
  const codecs = [
    ['deflate', deflateSync], ['x-gzip', gzipSync], ['gzip', gzipSync],
    ['br', brotliCompressSync], ['  GZIP ', gzipSync],
  ] as const;

  it.each(codecs)('decodes %s and counts uncompressed bytes', async (encoding, compress) => {
    const body = 'café';
    const { request } = respond(compress(body), encoding);
    await expect(broker().httpsFetch(url)).resolves.toEqual({
      status: 200, body, totalBytes: Buffer.byteLength(body), truncated: false,
    });
    expect(request.mock.calls[0][0]).toMatchObject({ headers: { 'accept-encoding': 'gzip, deflate, br' } });
  });

  it.each(codecs)('denies %s one decoded byte over quota', async (encoding, compress) => {
    const compressed = compress(Buffer.alloc(quota + 1));
    expect(compressed.length).toBeLessThan(quota);
    respond(compressed, encoding);
    const client = broker();
    await expect(client.httpsFetch(url)).rejects.toThrow(/BrokerDenied:http.fetch/);
    expect(client.getViolations()).toMatchObject([
      { resource: 'http.fetch', target: url, reason: 'Response exceeds manifest memory quota' },
    ]);
  });

  it('allows exactly the decoded quota', async () => {
    respond(deflateSync(Buffer.alloc(quota)), 'deflate');
    const result = await broker().httpsFetch(url);
    expect(result.totalBytes).toBe(quota);
    expect(result.body.length).toBe(quota);
  });

  it('destroys unsupported responses and records the denial', async () => {
    const { response } = respond(Buffer.from('unused'), 'zstd');
    const client = broker();
    await expect(client.httpsFetch(url)).rejects.toThrow(/Unsupported Content-Encoding/);
    expect(response.destroyed).toBe(true);
    expect(client.getViolations()).toMatchObject([
      { resource: 'http.fetch', target: url, reason: 'Unsupported Content-Encoding' },
    ]);
  });

  it.each([
    ['text/plain; charset=iso-8859-1', 'latin1'],
    ['text/plain; CHARSET="ISO-8859-1"', 'latin1'],
    ['text/plain; charset=not-a-real-charset', 'utf8'],
    ['text/plain; charset=', 'utf8'],
    ['invalid; charset=iso-8859-1', 'utf8'],
    ['text/plain', 'utf8'],
  ] as const)('reads %s', async (type, source) => {
    const bytes = Buffer.from('café', source);
    respond(bytes, 'identity', type);
    await expect(broker().httpsFetch(url)).resolves.toMatchObject({ body: 'café', totalBytes: bytes.length });
  });
});

describe('canonical manifest grants', () => {
  const nested = 'Data/Nested';
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';

  async function workspace() {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'v22-broker-'));
    onTestFinished(() => fs.rm(base, { recursive: true, force: true }));
    const root = path.join(base, 'workspace');
    await fs.mkdir(path.join(root, nested), { recursive: true });
    return root;
  }

  it('matches a nested grant through a workspace alias and a manifest alias', async () => {
    const root = await workspace();
    const alias = path.join(root, '..', 'alias');
    await fs.symlink(root, alias, linkType);
    await fs.symlink(path.join(root, nested), path.join(root, 'grant'), linkType);
    const client = broker(alias, ['../outside', 'grant']);
    await client.writeFile(nested + '/new', 'verified');
    expect(await fs.readFile(path.join(root, nested, 'new'), 'utf8')).toBe('verified');
    expect(await client.readFile('grant/new')).toBe('verified');
    expect(client.getViolations()).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('matches Windows casing for a new file and readback', async () => {
    const root = await workspace();
    const client = broker(root, ['DATA/nested']);
    await client.writeFile('data/NESTED/file', 'windows');
    expect(await client.readFile('Data/Nested/FILE')).toBe('windows');
  });

  it.each([
    { grants: [], target: 'file' },
    { grants: ['../outside'], target: 'file' },
    { grants: ['..'], target: 'file' },
    { grants: ['.'], target: 'bad\0path' },
    { grants: [nested], target: nested + 'Sibling/file' },
  ])('records denied reads and writes for $grants and $target', async ({ grants, target }) => {
    const client = broker(await workspace(), grants);
    await expect(client.readFile(target)).rejects.toThrow(/BrokerDenied:fs.read/);
    await expect(client.writeFile(target, 'blocked')).rejects.toThrow(/BrokerDenied:fs.write/);
    expect(client.getViolations()).toMatchObject([{ resource: 'fs.read', target }, { resource: 'fs.write', target }]);
  });

  it.each(['../outside', 'sibling'])('blocks links from the grant into %s', async destination => {
    const root = await workspace();
    const other = path.resolve(root, destination);
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'file'), 'original');
    await fs.symlink(other, path.join(root, nested, 'link'), linkType);
    const client = broker(root, [nested]);
    const target = nested + '/link/file';
    await expect(client.readFile(target)).rejects.toThrow(/BrokerDenied:fs.read/);
    await expect(client.writeFile(target, 'blocked')).rejects.toThrow(/BrokerDenied:fs.write/);
    expect(client.getViolations()).toMatchObject([{ resource: 'fs.read', target }, { resource: 'fs.write', target }]);
    expect(await fs.readFile(path.join(other, 'file'), 'utf8')).toBe('original');
  });
});
