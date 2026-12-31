import { setTimeout as sleep } from 'node:timers/promises';
import { applyGeneration } from '../src/policy.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchProviderModels, HttpModelClient, LEGACY_DEV_MASTER_SECRET, loadOrCreateMasterSecret, ProviderHttpError, SecretVault } from '../src/index.js';
import { fetchWithRetry, retryDelayMs, transient } from '../src/adapters/retry-policy.js';
import { nativeCompletion } from '../src/native.js';

vi.mock('node:timers/promises', { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  [413, 'Request Entity Too Large'],
  [400, '{"error":{"code":"context_length_exceeded"}}'],
  [400, 'prompt is too long: 210000 tokens > 200000 maximum'],
  [400, 'The input token count (3000) exceeds the maximum number of tokens allowed (2048).'],
  [400, "This model's maximum context length is 4096 tokens"],
  [500, 'input length exceeds the context window'],
  [400, 'requested tokens exceed num_ctx'],
] as const)('recognizes context overflow for HTTP %i %s', (status, body) => {
  expect(new ProviderHttpError(status, body)).toMatchObject({ isContextOverflow: true, isRateLimit: false });
});

it('preserves the complete provider error, code and retry deadline', async () => {
  const body = JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'busy'.repeat(500) } });
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 429, headers: { 'retry-after': '86400' } }));
  await expect(fetchWithRetry('https://example.test', {}, undefined, 1)).rejects.toMatchObject({
    name: 'ProviderHttpError', status: 429, isContextOverflow: false, isRateLimit: true,
    code: 'rate_limit_exceeded', retryAfterMs: 86400000, body, message: expect.stringContaining(body),
  });
  expect(retryDelayMs(0, new Date(86400000).toUTCString(), 0)).toBe(86400000);
});

const config = { kind: 'gemini', id: 'g', name: 'G', model: 'gemini-2.5-flash',
  baseUrl: 'https://example.test', contextWindow: 128000 } as const;
const input = { messages: [{ role: 'user' as const, content: 'hello' }] };

it('preserves native HTTP status for both custom sends and the standard retry transport', async () => {
  const body = JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'invalid parameter' } });
  const send = async () => new Response(body, { status: 400 });
  vi.spyOn(globalThis, 'fetch').mockImplementation(send);
  for (const run of [() => nativeCompletion(config, input, send), () => new HttpModelClient(config).complete(input)]) {
    await expect(run()).rejects.toMatchObject({
      name: 'ProviderHttpError', status: 400, code: 400, body, isContextOverflow: false, isRateLimit: false,
    });
  }
});

it('forwards a local HTTP 500 context error for compaction without resending the same prompt', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(
    { error: 'input length exceeds the context window' }, { status: 500 }));
  await expect(new HttpModelClient({ ...config, kind: 'ollama' }).complete(input))
    .rejects.toMatchObject({ isContextOverflow: true, status: 500 });
  expect(send).toHaveBeenCalledOnce();
});

it.each(['UND_ERR_BODY_TIMEOUT', 'UND_ERR_ABORTED', 'ECONNABORTED', 'ENOTFOUND'])('finds nested cause %s', code => {
  expect(transient(new Error('outer', { cause: new Error('middle', { cause: { code } }) }))).toBe(true);
  const cycle = new Error('cycle');
  cycle.cause = cycle;
  expect(transient(cycle)).toBe(false);
});

it('propagates cancellation during optional local metadata discovery', async () => {
  const controller = new AbortController();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'local' }] });
    controller.abort(new Error('cancel discovery'));
    throw controller.signal.reason;
  });
  await expect(fetchProviderModels({ kind: 'ollama', baseUrl: config.baseUrl, discovered: new Map(),
    signal: controller.signal })).rejects.toThrow('cancel discovery');
});

it('keeps the header wait alive beyond two minutes and honors caller cancellation', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let connected!: AbortSignal;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => new Promise<Response>((_, reject) => {
    connected = init!.signal!;
    connected.addEventListener('abort', () => reject(connected.reason));
  }));
  const pending = fetchWithRetry(config.baseUrl, {}, controller.signal);
  await vi.advanceTimersByTimeAsync(180000);
  expect(connected.aborted).toBe(false);
  controller.abort(new Error('cancelled by caller'));
  await expect(pending).rejects.toThrow('cancelled by caller');
});

it('honors a server delay beyond Node timer range until the caller aborts', async () => {
  const controller = new AbortController();
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('busy', { status: 429, headers: { 'retry-after': '3000000' } }));
  const pending = fetchWithRetry(config.baseUrl, {}, controller.signal);
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort(new Error('cancel backoff'));
  await expect(pending).rejects.toThrow('cancel backoff');
  expect(send).toHaveBeenCalledOnce();
});

function vaultDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'provider-vault-'));
  return { dir, key: join(dir, '.master.key'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

it('reopens the verified key after restart and decrypts persisted ciphertext without legacy fallback', () => {
  const { dir, key, cleanup } = vaultDirectory();
  try {
    const initial = loadOrCreateMasterSecret(dir);
    expect(initial.masterSecret).not.toBe(LEGACY_DEV_MASTER_SECRET);
    expect(readFileSync(key, 'utf8').trim()).toBe(initial.masterSecret);
    const ciphertext = new SecretVault(initial.masterSecret).encrypt('test-value');
    const reopened = loadOrCreateMasterSecret(dir);
    expect(new SecretVault(reopened.masterSecret).decryptDetailed(ciphertext))
      .toEqual({ plaintext: 'test-value', usedFallback: false });
  } finally { cleanup(); }
});

it('fails closed on unreadable or damaged keys and never overwrites existing data', () => {
  const { dir, key, cleanup } = vaultDirectory();
  try {
    writeFileSync(key, 'damaged');
    expect(() => loadOrCreateMasterSecret(dir)).toThrow(/master key/);
    expect(readFileSync(key, 'utf8')).toBe('damaged');
    expect(() => loadOrCreateMasterSecret(join(key, 'blocked'))).toThrow(/master key/);
    rmSync(key);
    mkdirSync(key);
    expect(() => loadOrCreateMasterSecret(dir)).toThrow(/master key/);
  } finally { cleanup(); }
});

it.each([
  ['retry in 30s', 30000], ['try again in 45 seconds', 45000],
  ['{"error":{"retry_after_ms":123}}', 123], ['{"error":{"retry_after":"1.5"}}', 1500],
  ['{"retry_after":2}', 2000], ['{"retry_after":-1}', undefined],
  ['retry in -1s', undefined], ['{"retry_after":"NaN"}', undefined],
] as const)('reads provider delay from %s', async (body, delay) => {
  expect((await ProviderHttpError.fromResponse(new Response(body, { status: 429 }))).retryAfterMs).toBe(delay);
});

const busy = () => Response.json({ error: { code: 'rate_limit_exceeded',
  message: 'Inference rate limit reached for this user; retry after 60 seconds' } }, { status: 429 });

it('waits for the full body-only deadline before sending again', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(busy()).mockResolvedValueOnce(new Response('ready'));
  vi.mocked(sleep).mockClear().mockImplementationOnce(async delay => {
    expect(delay).toBe(60000);
    expect(send).toHaveBeenCalledOnce();
  });
  expect(await (await fetchWithRetry(config.baseUrl, {})).text()).toBe('ready');
  expect(sleep).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(2);
});

it('cancels the body-only retry wait without another fetch', async () => {
  const controller = new AbortController();
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(busy());
  const pending = fetchWithRetry(config.baseUrl, {}, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('stop waiting'));
  await expect(pending).rejects.toThrow('stop waiting');
  expect(send).toHaveBeenCalledOnce();
});

it('uses verified effort tiers for fast purposes and preserves configured agent effort', () => {
  for (const [model, minimum] of [['gpt-5.1', 'none'], ['gpt-5', 'minimal'], ['o3', 'low']]) {
    for (const purpose of [undefined, 'agent', 'compaction', 'distillation'] as const) {
      const body: Record<string, unknown> = {};
      applyGeneration(body, { ...config, kind: 'openai', model, effort: 'high' }, undefined, 'high', purpose);
      expect(body.reasoning_effort).toBe(!purpose || purpose === 'agent' ? 'high' : minimum);
    }
  }
  const body = {};
  applyGeneration(body, { ...config, kind: 'openai-compatible', model: 'unknown', effort: 'high' },
    undefined, 'high', 'compaction');
  expect(body).not.toHaveProperty('reasoning_effort');
});

it('allows immediate local compaction fallback on a rate limit', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(busy());
  await expect(new HttpModelClient(config).streamComplete({ ...input, purpose: 'compaction' }, {}))
    .rejects.toMatchObject({ status: 429, retryAfterMs: 60000 });
  expect(send).toHaveBeenCalledOnce();
});

it.each([
  'Thu, 31 Dec 2026 15:20:00 GMT',
  'Thursday, 31-Dec-26 15:20:00 GMT',
  'Thu Dec 31 15:20:00 2026',
])('honors HTTP date %s in UTC', header => {
  expect(retryDelayMs(0, header, Date.UTC(2026, 11, 31, 15, 19))).toBe(60000);
});

it.each(['-1', '1.5', 'tomorrow', 'Jan 1 2099', 'Fri, 31 Feb 2096 00:00:00 GMT',
  'Sun, 06 Nov 1994 08:49:37 GMT'])('ignores invalid or expired Retry-After %s', async header => {
  const response = new Response('busy', { status: 503, headers: { 'retry-after': header } });
  expect((await ProviderHttpError.fromResponse(response)).retryAfterMs).toBeUndefined();
});

it('uses the larger of the jittered exponential delay and the server floor', () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  expect(retryDelayMs(0, '2')).toBe(5250);
  expect(retryDelayMs(1, '0')).toBe(10250);
  expect(retryDelayMs(2, '90')).toBe(90000);
});

it('bounds network retries and omits echoed credentials and nested causes', async () => {
  const secret = 'opaque-private-value';
  const error = Object.assign(new Error(secret), { code: 'ECONNRESET' });
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(error);
  const timer = vi.mocked(sleep).mockClear().mockResolvedValue(undefined);
  try {
    const pending = fetchWithRetry(config.baseUrl, { headers: { authorization: 'Bearer ' + secret } }, undefined, Infinity);
    await expect(pending).rejects.toMatchObject({ retryExhausted: true,
      message: 'Provider network error after 5 attempts: [redacted]' });
    await expect(pending).rejects.not.toHaveProperty('cause');
    expect(send).toHaveBeenCalledTimes(5);
    expect(timer).toHaveBeenCalledTimes(4);
  } finally {
    timer.mockReset();
  }
});
