import { newId } from '@harness/protocol';

export type Disposer = () => void | Promise<void>;
type DisposalResult = { disposedCount: number; errors: string[] };

/**
 * Spatio-Temporal Disposable Scope.
 * Every plugin, ephemeral L1 extension, or DAG branch owns a Scope.
 * All registered tools, hooks, timers, and subprocess handles attach a Disposer;
 * disposing the scope atomically reverses all side effects in strict LIFO order.
 */
export class Scope {
  public readonly id: string;
  private readonly disposers: Array<{ label: string; fn: Disposer }> = [];
  private readonly children = new Set<Scope>();
  private disposed = false;
  private disposing?: Promise<DisposalResult>;
  private readonly drains: Disposer[] = [];

  /** Stop admitting new work before resources used by in-flight callbacks are reclaimed. */
  beforeDispose(drain: Disposer): void {
    if (this.disposed) throw new Error('Cannot register drain on a disposed scope');
    this.drains.push(drain);
  }

  constructor(
    public readonly name: string,
    public readonly parent?: Scope,
  ) {
    if (parent?.isDisposed) {
      throw new Error(`Cannot attach child scope "${name}" to disposed parent "${parent.name}"`);
    }
    this.id = newId('scp');
    if (parent) {
      parent.children.add(this);
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get effectCount(): number {
    return this.disposers.length + this.drains.length;
  }

  /** Register a side-effect disposer bound to this scope's lifetime. */
  effect(label: string, disposer: Disposer): void {
    if (this.disposed) {
      throw new Error(`Cannot attach effect "${label}" to already-disposed scope "${this.name}"`);
    }
    this.disposers.push({ label, fn: disposer });
  }

  /** Create a child scope automatically disposed when this parent disposes. */
  fork(name: string): Scope {
    if (this.disposed) {
      throw new Error(`Cannot fork disposed scope "${this.name}"`);
    }
    return new Scope(name, this);
  }

  /** Drain, dispose children in reverse order, then unwind effects in LIFO order.
   * Concurrent callers wait for cleanup. Only the first receives counts and errors.
   */
  async dispose(): Promise<DisposalResult> {
    if (this.disposed) {
      if (this.disposing) await this.disposing;
      return { disposedCount: 0, errors: [] };
    }
    this.disposed = true;
    // Publish the promise before any synchronous cleanup callback can reenter dispose().
    let resolve!: (result: Promise<DisposalResult>) => void;
    this.disposing = new Promise<DisposalResult>(settle => { resolve = settle; });
    try {
      resolve(this.disposeResources());
      return await this.disposing;
    } finally {
      this.disposing = undefined;
    }
  }

  private async disposeResources(): Promise<DisposalResult> {
    const errors: string[] = [];
    let disposedCount = 0;

    if (this.drains.length) {
      const results = await Promise.allSettled(this.drains.splice(0).map(async drain => drain()));
      for (const result of results) {
        if (result.status === 'fulfilled') disposedCount++;
        else errors.push('drain: ' + String(result.reason));
      }
    }

    // 1. Dispose child scopes
    for (const child of Array.from(this.children).reverse()) {
      const res = await child.dispose();
      disposedCount += res.disposedCount;
      errors.push(...res.errors);
    }
    this.children.clear();

    // 2. Unwind own disposers in LIFO order
    while (this.disposers.length > 0) {
      const item = this.disposers.pop()!;
      try {
        await item.fn();
        disposedCount++;
      } catch (err) {
        errors.push(`${item.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.parent) {
      this.parent.children.delete(this);
    }
    return { disposedCount, errors };
  }
}
