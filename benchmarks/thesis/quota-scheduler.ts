import { setTimeout as wait } from 'node:timers/promises';
const minute = 60_000; // RPM and TPM are per minute
export type Limits = { rpm?: number; tpm?: number };
export function keysFromEnv() {
  const keys =
    process.env.THESIS_API_KEYS?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  if (!keys.length || new Set(keys).size !== keys.length) throw Error('Provide distinct THESIS_API_KEYS');
  return keys;
}
function deadline(value: string | null, now: number, reset = false) {
  if (!value) return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    // Gateways use delta seconds, Unix seconds or Unix milliseconds.
    if (reset && numeric >= 1e12) return numeric;
    if (reset && numeric >= 1e9) return numeric * 1000;
    return now + numeric * 1000;
  }
  const units = { ms: 1, s: 1000, m: minute, h: 60 * minute };
  if (/^(\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(value))
    return (
      now +
      [...value.matchAll(/([\d.]+)(ms|s|m|h)/g)].reduce(
        (sum, m) => sum + Number(m[1]) * units[m[2] as keyof typeof units],
        0,
      )
    );
  return Date.parse(value) || 0;
}
class Window {
  remaining: number;
  until = 0;
  private generation = 0;
  limit: number;
  constructor(private ceiling = Infinity) {
    this.remaining = this.limit = ceiling;
  }
  reserve(n: number, now: number) {
    if (now >= this.until) {
      this.remaining = this.limit;
      this.until = now + minute;
      this.generation++;
    }
    const generation = this.generation;
    this.remaining -= n;
    return (actual: number, headers: Headers, kind: 'requests' | 'tokens') => {
      if (this.generation !== generation) return;
      this.remaining += n - actual;
      const header = (key: string) =>
        headers.get('x-ratelimit-' + key + '-' + kind) ??
        (kind === 'requests' ? headers.get('x-ratelimit-' + key) : null);
      const limit = Number(header('limit'));
      if (limit > 0) this.limit = Math.min(this.ceiling, limit);
      const left = header('remaining');
      if (left !== null && Number.isFinite(Number(left)))
        this.remaining = Math.min(this.remaining, Number(left));
      else if (limit > 0) this.remaining = Math.min(this.remaining, this.limit - actual);
      const reset = deadline(header('reset'), Date.now(), true);
      if (reset > Date.now()) this.until = reset;
    };
  }
  ready(n: number, now: number) {
    if (n > this.limit) return Infinity;
    return this.remaining < n && now < this.until ? this.until : 0;
  }
}
class Bucket {
  rpm: Window;
  tpm: Window;
  blocked = 0;
  constructor(l: Limits = {}) {
    for (const v of Object.values(l))
      if (v !== undefined && (!Number.isSafeInteger(v) || v <= 0)) throw Error('Invalid quota');
    this.rpm = new Window(l.rpm);
    this.tpm = new Window(l.tpm);
  }
  ready(n: number, now: number) {
    return Math.max(this.blocked, this.rpm.ready(1, now), this.tpm.ready(n, now));
  }
  reserve(n: number, now: number) {
    const request = this.rpm.reserve(1, now),
      tokens = this.tpm.reserve(n, now);
    return (actual: number, h: Headers, retry: number) => {
      request(1, h, 'requests');
      tokens(actual, h, 'tokens');
      this.blocked = Math.max(this.blocked, retry);
    };
  }
}
export class QuotaScheduler {
  private next = 0;
  private buckets: Bucket[];
  private group?: Bucket;
  private wake = new AbortController();
  #keys: string[];
  constructor(keys = keysFromEnv(), limits: Limits = {}, shared?: Limits) {
    if (!keys.length) throw Error('Empty key pool');
    this.#keys = keys;
    this.buckets = keys.map(() => new Bucket(limits));
    if (shared) this.group = new Bucket(shared);
  }
  async reserve(estimate: number, signal?: AbortSignal) {
    const start = Date.now();
    if (!Number.isSafeInteger(estimate) || estimate < 0) throw Error('Invalid token reservation');
    for (;;) {
      signal?.throwIfAborted();
      const now = Date.now();
      let earliest = Infinity;
      for (let offset = 0; offset < this.buckets.length; offset++) {
        const i = (this.next + offset) % this.buckets.length;
        const buckets = this.group ? [this.buckets[i], this.group] : [this.buckets[i]];
        const ready = Math.max(...buckets.map((b) => b.ready(estimate, now)));
        if (ready > now) {
          earliest = Math.min(earliest, ready);
          continue;
        }
        this.next = (i + 1) % this.buckets.length;
        const finish = buckets.map((b) => b.reserve(estimate, now));
        let done = false;
        return {
          alias: 'key-' + (i + 1),
          queueWaitMs: now - start,
          authorize: (h: Headers) => h.set('authorization', 'Bearer ' + this.#keys[i]),
          reconcile: (status: number, h: Headers, body: string, actual?: number) => {
            if (done) throw Error('Duplicate reconciliation');
            done = true;
            const at = Date.now();
            const seconds = body.match(/retry after\s+([\d.]+)\s*seconds?/i)?.[1];
            let retry = Math.max(deadline(h.get('retry-after'), at), deadline(seconds ?? null, at));
            if (status === 429) {
              retry = Math.max(
                retry,
                ...['reset', 'reset-requests', 'reset-tokens'].map((k) =>
                  deadline(h.get('x-ratelimit-' + k), at, true),
                ),
              );
              if (retry <= at) retry = at + minute;
            }
            for (const f of finish) f(actual ?? estimate, h, retry);
            this.wake.abort();
            this.wake = new AbortController();
          },
        };
      }
      if (!isFinite(earliest)) throw Error('Reservation exceeds available TPM');
      const wake = this.wake.signal;
      // Node timers accept signed 32-bit millisecond delays. Recheck after each segment.
      try {
        await wait(Math.min(earliest - now, 2 ** 31 - 1), undefined, {
          signal: signal ? AbortSignal.any([signal, wake]) : wake,
        });
      } catch (e) {
        signal?.throwIfAborted();
        if (!wake.aborted) throw e;
      }
    }
  }
}
