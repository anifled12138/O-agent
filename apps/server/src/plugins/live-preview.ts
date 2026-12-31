import type { Page } from 'playwright-core';

// One CDP screencast per view. A slow reader only needs the latest frame.
export async function livePreview(page: Page, active: () => boolean, signal: AbortSignal, release: () => void): Promise<Response> {
  const session = await page.context().newCDPSession(page);
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let latest: string | undefined;
  let closed = false;
  let sent = 0;
  const encoder = new TextEncoder();
  const timer = setInterval(() => {
    if (!active()) return stop();
    if (!controller?.desiredSize || (!latest && Date.now() - sent < 4000)) return;
    controller.enqueue(encoder.encode(JSON.stringify(latest ? { image: latest } : {}) + '\n'));
    latest = undefined;
    sent = Date.now();
  }, 100).unref();

  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    page.off('close', stop);
    controller?.close();
    release();
    void session.detach().catch(err => {
      if (!page.isClosed()) console.warn('Preview detach failed', err);
    });
  }

  signal.addEventListener('abort', stop, { once:true });
  page.once('close', stop);
  session.on('Page.screencastFrame', ({ data, sessionId }) => {
    if (closed || !active()) return stop();
    latest = data;
    void session.send('Page.screencastFrameAck', { sessionId }).catch(stop);
  });
  try {
    signal.throwIfAborted();
    if (!active()) throw new Error('活动标签已变化');
    await session.send('Page.startScreencast', { format:'jpeg', quality:60, everyNthFrame:1 });
    if (closed) throw new Error('实时预览已结束');
    const stream = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      cancel() { controller = undefined; stop(); },
    });
    return new Response(stream, { headers: {
      'Content-Type':'application/x-ndjson',
      'Cache-Control':'no-store, no-transform',
      'X-Accel-Buffering':'no',
    } });
  } catch (error) {
    stop();
    throw error;
  }
}
