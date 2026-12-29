import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { streamChatTurn, subscribeSessionStream } from '../src/api';
import {
  AUTH_STORAGE_KEY, ApiError, apiFetch, clearAuthToken, fetchDomain,
  getAuthToken, onAuthExpired, setAuthToken,
} from '../src/services/httpClient';
import { approvalSettingsApi, uiPluginsApi } from '../src/services/platformApi';
import { agentsApi, gitApi } from '../src/services/workbenchApi';

const request = vi.fn<typeof fetch>();

beforeEach(() => {
  const items = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  vi.stubGlobal('fetch', request.mockReset());
});

afterEach(() => vi.unstubAllGlobals());

it('uses persisted credentials and preserves supplied headers, including plugin context', async () => {
  setAuthToken('token');
  expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe('token');
  request.mockResolvedValueOnce(Response.json({ item: null }));
  await uiPluginsApi.kvGet('a/b', 'test', 'panel');
  const [url, init] = request.mock.calls[0];
  expect(url).toBe('/api/v2/ui-panels/a%2Fb/kv/test');
  const headers = new Headers(init?.headers);
  expect(headers.get('Authorization')).toBe('Bearer token');
  expect(headers.get('X-O-Agent-Panel-Id')).toBe('panel');
  clearAuthToken();
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await agentsApi.deleteRole('demo');
  expect(new Headers(request.mock.calls[1][1]?.headers).has('Authorization')).toBe(false);
});

it('only expires the credential that actually received a 401', async () => {
  const expired = vi.fn();
  const unsubscribe = onAuthExpired(expired);
  try {
    setAuthToken('old');
    request.mockImplementation(async () => Response.json({ error: 'denied' }, { status: 401 }));
    const late = agentsApi.listRoles();
    setAuthToken('new');
    expect(await late).toMatchObject({ source: 'auth_required' });
    await expect(apiFetch('/nodes', { token: 'candidate' })).rejects.toMatchObject({ status: 401, message: 'denied' });
    expect(getAuthToken()).toBe('new');
    expect(expired).not.toHaveBeenCalled();
    await expect(subscribeSessionStream('id', vi.fn())).rejects.toBeInstanceOf(ApiError);
    expect(expired).toHaveBeenCalledOnce();
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
  } finally {
    unsubscribe();
  }
});

it.each([403, 404, 409, 500, 503])('classifies HTTP %i by status and retries against the server', async status => {
  request.mockResolvedValueOnce(Response.json({ error: 'offline' }, { status }));
  const failed = await gitApi.getDiff('session');
  expect(failed).toMatchObject({
    source: status === 403 ? 'auth_required' : status === 500 ? 'error' : 'unavailable',
    data: [], error: expect.any(String),
  });
  request.mockResolvedValueOnce(Response.json({ diffs: [{ relPath: 'actual.txt' }] }));
  expect(await gitApi.getDiff('session')).toEqual({ source: 'live', data: [{ relPath: 'actual.txt' }] });
});

it('distinguishes failed reads from empty results and rejects unverified writes', async () => {
  request.mockRejectedValueOnce(new TypeError('offline'));
  expect(await uiPluginsApi.listPanels()).toMatchObject({ source: 'unavailable' });
  request.mockResolvedValueOnce(new Response('<html>fallback</html>'));
  expect(await fetchDomain(() => apiFetch('/test'), null)).toMatchObject({ data: null, source: 'error' });
  request.mockResolvedValueOnce(Response.json({ protectVaultFiles: true }));
  await expect(approvalSettingsApi.update({ protectVaultFiles: false })).rejects.toThrow('回读');
  request.mockResolvedValueOnce(Response.json({ error: 'conflict' }, { status: 409 }));
  await expect(agentsApi.deleteRole('role')).rejects.toMatchObject({ status: 409, message: 'conflict' });
});

it('shares authenticated SSE framing between POST chat and GET panel events', async () => {
  setAuthToken('token');
  request.mockImplementation(async () => {
    const bytes = new TextEncoder().encode(': heartbeat\r\n\r\ndata: {"epoch":1,\r\ndata: "name":"界"}\r\n\r\ndata: {"epoch":2}');
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const onEvent = vi.fn();
  const signal = new AbortController().signal;
  await streamChatTurn('id', { content: 'text' }, onEvent, signal);
  await uiPluginsApi.subscribePanelEvents(onEvent, signal);
  expect(onEvent.mock.calls.map(([event]) => event.epoch)).toEqual([1, 2, 1, 2]);
  expect(onEvent.mock.calls[0][0].name).toBe('界');
  for (const [, init] of request.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer token');
    expect(headers.get('Accept')).toBe('text/event-stream');
    expect(init?.signal).toBe(signal);
  }
  expect(request.mock.calls[0][1]?.method).toBe('POST');
  expect(new Headers(request.mock.calls[0][1]?.headers).get('Content-Type')).toBe('application/json');
});
