// Node coerces delays above signed int32 milliseconds to 1ms. Schedule long
// deadlines in representable intervals, always measured against the original end.
export function scheduleDeadline(ms: number, expire: () => void, unref = false) {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Invalid deadline');
  const end = performance.now() + ms;
  let timer: NodeJS.Timeout;
  function arm() {
    const remaining = end - performance.now();
    timer = setTimeout(() => {
      if (performance.now() < end) arm();
      else expire();
    }, Math.min(0x7fffffff, Math.ceil(remaining)));
    if (unref) timer.unref();
  }
  arm();
  return () => clearTimeout(timer);
}
