/** Decode SSE across arbitrary UTF-8 and CRLF boundaries. A provider decides what counts as completion. */
async function* frames(res: Response, signal?: AbortSignal) {
  if (!res.body) throw new Error('Empty SSE stream');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const batch = pending.split(/\r?\n\r?\n/);
      pending = done ? '' : batch.pop()!;
      for (const frame of batch) {
        signal?.throwIfAborted();
        const lines = frame.split(/\r?\n/);
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (data || event === 'error') yield { event, data };
      }
      if (done) return;
    }
  } finally {
    await reader.cancel();
  }
}

export function errorDetail(error: unknown): string {
  if (typeof error === 'string') return error.slice(0, 400);
  if (error && typeof error === 'object' && 'message' in error) return String(error.message).slice(0, 400);
  return JSON.stringify(error)?.slice(0, 400) ?? 'Unknown provider error';
}

export async function* events<T>(res: Response, provider: string, signal?: AbortSignal) {
  for await (const { event, data } of frames(res, signal)) {
    if (event === 'error') throw new Error(`${provider} SSE error: ${data.slice(0, 400)}`);
    if (data.trim() === '[DONE]') {
      yield '[DONE]' as const;
      return;
    }
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data);
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Expected JSON object');
    } catch (cause) {
      throw new Error(`Invalid ${provider} stream frame`, { cause });
    }
    frame.type ??= event;
    if (frame.error || frame.type === 'error') {
      throw new Error(`${provider} SSE error: ${errorDetail(frame.error ?? frame)}`);
    }
    yield frame as T;
  }
}
