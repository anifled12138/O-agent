import http from 'node:http';
import { Readable } from 'node:stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { coreMemoryMb } from '../src/plugins/shared.js';
import { htmlToReadableText, pinnedFetch, readWebText } from '../src/plugins/web-fetch.js';

// Exercise the real byte counters with a one-MiB fixture quota instead of allocating the production heap.
vi.mock('../src/plugins/shared.js', () => ({ coreMemoryMb: 1 }));
const budget = coreMemoryMb * 1024 ** 2;

afterEach(() => { vi.restoreAllMocks(); });

it('honors a supported non-UTF-8 charset', async () => {
  const response = new Response(Buffer.from('café', 'latin1'), {
    headers: { 'content-type': 'text/plain; charset="iso-8859-1"' },
  });
  await expect(readWebText(response)).resolves.toBe('café');
});

it.each(['utf8mb4', 'unknown-xyz', 'none'])('streams UTF-8 across chunks for %s', async charset => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(0xe2));
      controller.enqueue(Uint8Array.of(0x82, 0xac));
      controller.close();
    },
  });
  const response = new Response(body, { headers: { 'content-type': 'text/plain; charset=' + charset } });
  await expect(readWebText(response)).resolves.toBe('€');
});

it('cancels a stream when cumulative bytes exceed the policy after charset fallback', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(budget));
      controller.enqueue(Uint8Array.of(1));
    },
    cancel,
  });
  const response = new Response(body, { headers: { 'content-type': 'text/plain; charset=utf8mb4' } });
  await expect(readWebText(response)).rejects.toThrow('Response exceeds memory policy');
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

function get(host = '8.8.8.8') {
  return pinnedFetch(new URL('http://' + host + '/'), {
    method: 'GET', redirect: 'manual', signal: new AbortController().signal,
  });
}

function mockResponse(encoding: string, bytes: Buffer) {
  const transport: {
    request(options: http.RequestOptions, receive: (res: http.IncomingMessage) => void):
      Pick<http.ClientRequest, 'on' | 'end'>;
  } = http;
  return vi.spyOn(transport, 'request').mockImplementation((_options, receive) => {
    receive(Object.assign(Readable.from([bytes], { objectMode: false }), {
      statusCode: 200,
      headers: { 'content-encoding': encoding, 'content-length': String(bytes.length) },
    }) as http.IncomingMessage);
    return { on: vi.fn(), end: vi.fn() };
  });
}

const codecs = [
  ['deflate', deflateSync], ['x-gzip', gzipSync], [' GZIP ', gzipSync], ['br', brotliCompressSync],
] as const;

it.each(codecs)('decodes %s and removes compressed metadata', async (encoding, compress) => {
  const text = 'Hello 世界';
  const request = mockResponse(encoding, compress(Buffer.from(text)));
  const response = await get();
  expect(request.mock.calls[0][0].headers).toMatchObject({ 'accept-encoding': 'gzip, deflate, br' });
  expect(response.headers.has('content-encoding')).toBe(false);
  expect(response.headers.has('content-length')).toBe(false);
  await expect(readWebText(response)).resolves.toBe(text);
});

it.each(codecs)('bounds %s expansion before the text reader', async (encoding, compress) => {
  mockResponse(encoding, compress(Buffer.alloc(budget + 1)));
  const response = await get();
  await expect(response.arrayBuffer()).rejects.toThrow('Decompressed body exceeds memory policy');
});

it('passes identity through unchanged', async () => {
  mockResponse('identity', Buffer.from('plain'));
  await expect((await get()).text()).resolves.toBe('plain');
});

it('rejects unsupported encodings explicitly', async () => {
  mockResponse('unknown', Buffer.from('data'));
  await expect(get()).rejects.toThrow('Unsupported Content-Encoding: unknown');
});

it.each(['127.0.0.1', '[::ffff:127.0.0.1]', 'localhost'])('blocks %s before HTTP', async host => {
  const request = mockResponse('identity', Buffer.alloc(0));
  await expect(get(host)).rejects.toThrow('Blocked non-public address');
  expect(request).not.toHaveBeenCalled();
});

it('preserves block and break boundaries while discarding scripts and styles', () => {
  const html = '<script>hidden()</script><style>hidden</style>A<br>B<br/>C<br />D<hr>E<HR />F</p>G';
  expect(htmlToReadableText(html).text).toBe('A\nB\nC\nD\nE\nF\nG');
});

it('decodes named and numeric entities once in titles and body text', () => {
  const encoded = '&apos;&#39;&#x2F;&#65;&#x1F600;&nbsp;&amp;&lt;&gt;&quot;&amp;#65;';
  const decoded = "''/A😀 &<>\"&#65;";
  expect(htmlToReadableText('<title>' + encoded + '</title>').title).toBe(decoded);
  expect(htmlToReadableText('<p>' + encoded + '</p>').text).toBe(decoded);
});

it('leaves out-of-range and surrogate references intact', () => {
  const invalid = '&#1114112;&#x110000;&#xD800;&#57343;';
  expect(htmlToReadableText('<title>' + invalid + '</title>').title).toBe(invalid);
  expect(htmlToReadableText('<p>' + invalid + '</p>').text).toBe(invalid);
});
