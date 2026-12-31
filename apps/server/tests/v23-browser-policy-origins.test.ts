import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { allowedSocket, allowedTarget, approvedOrigins } from '../src/plugins/browser-policy.js';

beforeEach(() => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', 'https://Example.COM:443/ , HTTP://127.0.0.1:3000 ');
  vi.stubEnv('HARNESS_PORT', '8787');
  vi.stubEnv('HARNESS_HOST', ' Control.Example.COM ');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('canonicalizes configured origins and preserves target paths', async () => {
  expect(allowedTarget('https://example.com/page', true).pathname).toBe('/page');
  expect(allowedTarget('http://127.0.0.1:3000/app', false).pathname).toBe('/app');
  const { origins } = await approvedOrigins('https://example.com/page', ['http://127.0.0.1:3000'], true, false);
  expect(origins).toEqual(new Set(['https://example.com', 'http://127.0.0.1:3000']));
});

it('ignores invalid entries without losing valid HTTP default ports or widening scope', () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', [
    '', 'not-a-url', 'https://example.com:bad', 'https://user:pass@evil.com', 'https://example.com/subpath',
    'https://example.com/admin/..', 'https://example.com/?', 'https://example.com/#', 'ftp://example.com',
    'http://localhost:80/',
  ].join(','));
  expect(allowedTarget('http://localhost/app', true).origin).toBe('http://localhost');
  for (const url of ['https://example.com', 'https://evil.com']) {
    expect(() => allowedTarget(url, true)).toThrow(/未授权/);
  }
});

it('keeps an invalid-only configuration restrictive on desktop', () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', 'not-a-url');
  expect(() => allowedTarget('https://example.com', false)).toThrow(/未授权/);
});

it('requires explicit cloud and relay approval for public origins', async () => {
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', undefined);
  await expect(approvedOrigins('https://example.com', [], true, false)).rejects.toThrow(/未授权/);
  await expect(approvedOrigins('https://example.com', [], false, true)).rejects.toThrow(/未授权/);
});

it('blocks the configured control host regardless of case and whitespace', () => {
  const url = 'https://control.example.com:8787';
  vi.stubEnv('HARNESS_BROWSER_ORIGINS', url);
  expect(() => allowedTarget(url, true)).toThrow(/控制端口/);
});

it('restricts sockets to corresponding approved web schemes and rejects credentials', async () => {
  const { origins } = await approvedOrigins('https://example.com', ['http://127.0.0.1:3000'], true, false);
  expect(allowedSocket('wss://example.com/socket', origins)).toBe(true);
  expect(allowedSocket('ws://127.0.0.1:3000/socket', origins)).toBe(true);
  expect(allowedSocket('ws://example.com/socket', origins)).toBe(false);
  expect(allowedSocket('wss://127.0.0.1:3000/socket', origins)).toBe(false);
  expect(allowedSocket('wss://user:pass@example.com/socket', origins)).toBe(false);
});
