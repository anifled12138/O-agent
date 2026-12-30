import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchProviderModels, HttpModelClient, LEGACY_DEV_MASTER_SECRET, loadOrCreateMasterSecret, ProviderHttpError, SecretVault } from '../src/index.js';
import { fetchWithRetry, retryDelayMs, transient } from '../src/adapters/retry-policy.js';
import { nativeCompletion } from '../src/native.js';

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
