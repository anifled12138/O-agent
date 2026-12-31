import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithRetry, ProviderHttpError } from '../src/adapters/retry-policy.js';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  ['Please try again in 1m', 60_000],
  ['Retry after 2 minutes', 120_000],
  ['Try again in 1.5 min', 90_000],
  ['Retry in 2 mins', 120_000],
  ['Please try again in 1m30s', 90_000],
  ['Try again in 1m 20.5s', 80_500],
  ['{"error":{"message":"Try again in 2m 5s"}}', 125_000],
  ['Retry in 250ms', 250],
  ['Retry in 250 milliseconds', 250],
  ['Retry after 12s', 12_000],
  ['{"error":{"retry_after_ms":750,"message":"Retry in 1m"}}', 750],
  ['{"retry_after":"2.5"}', 2_500],
  ['Retry in 1month', undefined],
] as const)('reads the cooldown from %s', async (body, expected) => {
  const error = await ProviderHttpError.fromResponse(new Response(body, { status: 429 }));
  expect(error.retryAfterMs).toBe(expected);
});

it('ignores a compound delay that overflows during conversion', async () => {
  const minutes = BigInt(Number.MAX_VALUE);
  const response = new Response(`Retry in ${minutes}m30s`, { status: 429 });
  expect((await ProviderHttpError.fromResponse(response)).retryAfterMs).toBeUndefined();
});

it('prefers Retry-After over a compound body delay', async () => {
  const response = new Response('Retry in 1m30s', { status: 429, headers: { 'Retry-After': '7' } });
  expect((await ProviderHttpError.fromResponse(response)).retryAfterMs).toBe(7_000);
});

it('releases the request timer reference while fetch is pending', async () => {
  const response = new Response('ready');
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const pending = fetchWithRetry('https://example.test', {}, undefined, 1, 1_000);
  expect(timers.mock.results[0].value.hasRef()).toBe(false);
  await expect(pending).resolves.toBe(response);
});
