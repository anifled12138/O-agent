import { afterEach, expect, it, vi } from 'vitest';
import { endpoint, peerError } from '../src/transport.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('canonicalizes mixed-case origins, trailing slashes and IPv4/IPv6 default ports', () => {
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS',
    ' , HTTP://127.0.0.1:8787/, invalid, http://127.0.0.1:80, HtTpS://[::1]:443/, http://[::1]:9999/ ');
  for (const origin of ['http://127.0.0.1:8787', 'http://127.0.0.1', 'https://[::1]', 'http://[::1]:9999']) {
    expect(endpoint(origin + '/rpc').href).toBe(origin + '/rpc');
  }
  expect(() => endpoint('https://127.0.0.1:8787')).toThrow();
  expect(() => endpoint('http://[::1]')).toThrow();
});

it.each([
  '', 'not a URL', 'http://127.0.0.1:99999', 'http://127.0.0.1/rpc', 'http://127.0.0.1/path/..',
  'http://127.0.0.1/?', 'http://127.0.0.1/#', 'http://user:pass@127.0.0.1',
  'http://127.1', 'ftp://127.0.0.1', 'http://localhost', 'http://example.com', 'http://192.168.1.1',
])('ignores invalid or non-loopback entry "%s" without losing valid entries', entry => {
  vi.stubEnv('O_AGENT_LOOPBACK_ORIGINS', entry + ', https://[::1]/');
  expect(endpoint('https://[::1]/rpc').pathname).toBe('/rpc');
  expect(() => endpoint('http://127.0.0.1')).toThrow();
  expect(() => endpoint(entry)).toThrow();
});

it.each([
  'private_key', 'private-key', 'privateKey', 'access_key', 'access-key', 'accessKey',
  'client_secret', 'client-secret', 'clientSecret', 'refresh_token', 'refresh-token', 'refreshToken',
  'X-API-Key', 'Set-Cookie', 'authorization', 'cookie', 'password', 'secret', 'token', 'api_key',
])('masks %s assignments and nested fields while retaining diagnostic context', key => {
  const error = peerError({
    message: key + '=sensitive',
    data: { nested: [{ [key]: { value: 'sensitive' }, note: key + ': sensitive' }, 'trace-id'] },
  });
  expect(error.message).toBe(key + '=[redacted]');
  expect(error.data).toEqual({ nested: [{ [key]: '[redacted]', note: key + ': [redacted]' }, 'trace-id'] });
});

it('masks reflected credentials, bearer and provider tokens in messages, nested strings and keys', () => {
  const message = 'denied reflected Bearer unrelated pt_live_A-1_b sk-proj_A9-z';
  const masked = 'denied [redacted] Bearer [redacted] [redacted] [redacted]';
  const error = peerError({ message, data: [[message, { 'sk-proj_A9-z': 'sensitive' }, { 'pt_live_A-1_b': 'sensitive' }]] }, 'reflected');
  expect(error.message).toBe(masked);
  expect(error.data).toEqual([[masked, { '[redacted]': '[redacted]' }, { '[redacted]': '[redacted]' }]]);
});

it('masks quoted multi-word values and cookie headers with multiple values', () => {
  const message = 'private_key="sensitive material"\nCookie: session=first; other=second\nSet-Cookie: id=third; Secure';
  expect(peerError({ message }).message).toBe('private_key=[redacted]\nCookie: [redacted]\nSet-Cookie: [redacted]');
});
