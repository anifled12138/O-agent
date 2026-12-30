/**
 * Browser-safe Microkernel-inspired Scope / Disposer for Open Client Extensions.
 * Guarantees deterministic LIFO teardown of every resource registered through `ctx`.
 */
export type DisposeFn = () => void;

export class ExtensionScope {
  private readonly controller = new AbortController();
  private readonly cleanups: DisposeFn[] = [];
  private disposed = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  onDispose(fn: DisposeFn): DisposeFn {
    if (this.disposed) {
      try {
        fn();
      } catch {
        // Ignore late cleanup error on already-disposed scope
      }
      return () => {};
    }
    this.cleanups.push(fn);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      const idx = this.cleanups.indexOf(fn);
      if (idx >= 0) this.cleanups.splice(idx, 1);
    };
  }

  listen<K extends keyof WindowEventMap>(
    target: Window,
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): DisposeFn;
  listen<K extends keyof DocumentEventMap>(
    target: Document,
    type: K,
    listener: (ev: DocumentEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): DisposeFn;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): DisposeFn;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): DisposeFn {
    if (this.disposed) return () => {};
    target.addEventListener(type, listener, options);
    const dispose = () => target.removeEventListener(type, listener, options);
    return this.onDispose(dispose);
  }

  interval(fn: () => void, ms: number): DisposeFn {
    if (this.disposed) return () => {};
    const id = window.setInterval(() => {
      if (!this.disposed) fn();
    }, ms);
    return this.onDispose(() => window.clearInterval(id));
  }

  timeout(fn: () => void, ms: number): DisposeFn {
    if (this.disposed) return () => {};
    const id = window.setTimeout(() => {
      if (!this.disposed) fn();
    }, ms);
    return this.onDispose(() => window.clearTimeout(id));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.controller.abort();
    } catch {
      // Ignore abort errors
    }
    while (this.cleanups.length > 0) {
      const fn = this.cleanups.pop()!;
      try {
        fn();
      } catch (err) {
        console.warn('[OpenUI ExtensionScope] cleanup error:', err);
      }
    }
  }
}
