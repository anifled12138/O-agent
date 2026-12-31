import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { QuotaScheduler } from './quota-scheduler.js';

export function usage(raw?: any) {
  const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);
  const promptTokens = count(raw?.prompt_tokens ?? raw?.input_tokens);
  const completionTokens = count(raw?.completion_tokens ?? raw?.output_tokens);
  const cachedPromptTokens = count(
    raw?.prompt_tokens_details?.cached_tokens ??
      raw?.input_tokens_details?.cached_tokens ??
      raw?.prompt_cache_hit_tokens,
  );
  const reasoningTokens = count(
    raw?.completion_tokens_details?.reasoning_tokens ?? raw?.output_tokens_details?.reasoning_tokens,
  );
  return {
    promptTokens,
    completionTokens,
    cachedPromptTokens,
    reasoningTokens,
    usageSource:
      promptTokens !== null && completionTokens !== null
        ? ('provider_reported' as const)
        : ('unavailable' as const),
  };
}
export type Meter = ReturnType<typeof usage> & {
  trialId: string;
  keyAlias: string;
  status: number;
  queueWaitMs: number;
  activeExecMs: number;
  wallClockMs: number;
  startedAt: number;
  toolCount: number;
  streamComplete: boolean;
};
export async function meteredProxy(opts: {
  scheduler: QuotaScheduler;
  base: string;
  model: string;
  trialId: string;
  record: (m: Meter) => void;
  transport?: typeof fetch;
}) {
  const token = randomUUID();
  const pending = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const server = createServer((req, res) => {
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    async function handle() {
      if (
        req.headers.authorization === 'Bearer ' + token &&
        req.method === 'GET' &&
        req.url === '/v1/models'
      ) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: opts.model, object: 'model' }] }));
        return;
      }
      if (
        req.headers.authorization !== 'Bearer ' + token ||
        req.method !== 'POST' ||
        !['/v1/chat/completions', '/v1/responses'].includes(req.url!)
      ) {
        res.writeHead(403).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.model !== opts.model) {
        res.writeHead(400).end();
        return;
      }
      if (body.stream && req.url?.endsWith('completions'))
        body.stream_options = { ...body.stream_options, include_usage: true };
      const data = JSON.stringify(body);
      // Reserve UTF-8 byte fallback tokens plus requested output. Never report this as usage.
      const startedAt = Date.now();
      const slot = await opts.scheduler.reserve(
        Buffer.byteLength(data) +
          (body.max_completion_tokens ?? body.max_tokens ?? body.max_output_tokens ?? 0),
        abort.signal,
      );
      const headers = new Headers({ 'content-type': 'application/json' });
      let upstream: Response | undefined,
        raw = '',
        streamComplete = false;
      let counts = usage();
      let terminal = false;
      function consume(frame: string) {
        if (!frame) return;
        if (frame === '[DONE]') {
          terminal = true;
          return;
        }
        const event = JSON.parse(frame);
        if (
          event.type === 'response.completed' ||
          event.choices?.some((c: { finish_reason?: string }) => c.finish_reason)
        )
          terminal = true;
        const u = event.usage ?? event.response?.usage;
        if (u) counts = usage(u);
      }
      function drainFrames(final = false) {
        const lines = raw.split(/\r?\n/);
        raw = final ? '' : lines.pop()!;
        for (const line of lines)
          if (line.startsWith('data:')) consume(line.substring('data:'.length).trim());
      }
      try {
        slot.authorize(headers);
        upstream = await (opts.transport ?? fetch)(
          opts.base.replace(/\/+$/, '') + req.url!.substring('/v1'.length),
          { headers, method: 'POST', body: data, signal: abort.signal, redirect: 'error' },
        );
        const mime = upstream.headers.get('content-type') ?? 'application/json';
        res.writeHead(upstream.status, { 'content-type': mime });
        const sse = mime.includes('text/event-stream');
        const decoder = new TextDecoder();
        if (upstream.body)
          for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
            raw += decoder.decode(chunk, { stream: true });
            if (sse && upstream.ok) drainFrames();
            if (upstream.ok && !res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
          }
        raw += decoder.decode();
        if (upstream.ok) {
          if (sse) drainFrames(true);
          else consume(raw);
        }
        streamComplete = !sse || terminal;
      } finally {
        const status = upstream?.status ?? 0;
        const actual =
          counts.promptTokens === null || counts.completionTokens === null
            ? undefined
            : counts.promptTokens + counts.completionTokens;
        slot.reconcile(status, upstream?.headers ?? new Headers(), upstream?.ok ? '' : raw, actual);
        const wallClockMs = Date.now() - startedAt;
        try {
          opts.record({
            ...counts,
            status,
            trialId: opts.trialId,
            keyAlias: slot.alias,
            startedAt,
            queueWaitMs: slot.queueWaitMs,
            activeExecMs: wallClockMs - slot.queueWaitMs,
            wallClockMs,
            toolCount: body.tools?.length ?? 0,
            streamComplete,
          });
        } catch (e) {
          failures.push(e);
          throw e;
        }
      }
      // Never forward gateway diagnostics that may echo credentials.
      res.end(
        upstream.ok ? undefined : JSON.stringify({ error: { message: 'Gateway HTTP ' + upstream.status } }),
      );
    }
    const job = handle().catch(() => {
      // A transport failure has its own status-0 row. Let the harness retry.
      // Artifact write errors are rethrown at close even if the client disconnected.
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    pending.add(job);
    void job.then(() => pending.delete(job));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    token,
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    async close() {
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
      await Promise.all(pending);
      if (failures.length) throw Error('Proxy transport or metering failed');
    },
  };
}
