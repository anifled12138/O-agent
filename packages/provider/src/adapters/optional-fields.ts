import { fetchWithRetry, ProviderHttpError, transportAttempts } from './retry-policy.js';
import type { CompletionPurpose, ProviderConfig } from './types.js';

const optional = new Set([
  'prompt_cache_key', 'reasoning_effort', 'reasoning', 'thinking',
  'stream_options', 'parallel_tool_calls', 'verbosity',
]);
const unsupported = new Map<string, Set<string>>();

function rejectedHint(error: ProviderHttpError, body: Record<string, unknown>) {
  if (error.status !== 400 || error.isContextOverflow || error.isRateLimit) return;
  let detail: { type?: unknown; message?: unknown; code?: unknown; param?: unknown } | string;
  try {
    const parsed = JSON.parse(error.body);
    detail = parsed?.error ?? parsed;
  } catch {
    detail = error.body;
  }
  if (typeof detail === 'string') detail = { message: detail };
  if (detail?.type && detail.type !== 'invalid_request_error') return;
  const message = detail?.message ?? '';
  if (typeof message !== 'string' ||
      /required|missing|api[_ -]?key|authenticat|\btool[_ -]?calls?\b|messages?\[|schema|unknown model|model not found/i.test(message) ||
      /auth|model_not_found|invalid_value|invalid_type|missing/i.test(String(detail?.code ?? ''))) return;
  const param = detail?.param;
  if (param != null) return typeof param === 'string' && optional.has(param) && body[param] !== undefined ? param : undefined;

  // Match the rejected parameter itself, never incidental mentions in echoed request data.
  const rejection = String.raw`(?:unsupported|unknown|unrecognized|unexpected|not allowed|not supported|not permitted|does not support|doesn't support)`;
  const label = String.raw`(?:(?:the\s+)?(?:request\s+)?(?:parameter|argument|field|key)\s*)?`;
  for (const field of optional) {
    if (body[field] === undefined) continue;
    const name = String.raw`(?<![\w.])["'\x60]?${field}["'\x60]?(?![\w.])`;
    const pattern = String.raw`\b${rejection}\s+${label}:?\s*${name}|${name}\s+(?:is\s+)?${rejection}\b`;
    if (new RegExp(pattern, 'i').test(message)) return field;
  }
}

// Retry only the rejected HTTP envelope, before any stream or tool reaches the caller.
export async function postCompletion(config: ProviderConfig, url: string, body: Record<string, unknown>,
  headers: Record<string, string>, signal?: AbortSignal, purpose?: CompletionPurpose) {
  const key = JSON.stringify([config.id, config.baseUrl.replace(/\/+$/, ''), config.model]);
  const payload = { ...body };
  for (const field of unsupported.get(key) ?? []) delete payload[field];
  for (;;) {
    try {
      return await fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload) },
        signal, transportAttempts(purpose));
    } catch (error) {
      if (!(error instanceof ProviderHttpError)) throw error;
      const field = rejectedHint(error, payload);
      if (!field) throw error;
      // Each distinct hint can trigger one retry. A repeated rejection propagates.
      delete payload[field];
      const fields = unsupported.get(key) ?? new Set<string>();
      fields.add(field);
      unsupported.set(key, fields);
    }
  }
}
