import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { Scope } from '../src/scope.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('Scope disposal', () => {
  it('finishes drains before reversing children and effects, then detaches from its parent', async () => {
    const parent = new Scope('parent');
    const scope = parent.fork('scope');
    const order: string[] = [];
    scope.beforeDispose(async () => { await setImmediate(); order.push('drain'); });
    scope.fork('a').effect('close', () => { order.push('child a'); });
    scope.fork('b').effect('close', () => { order.push('child b'); });
    scope.effect('first', () => { order.push('first'); });
    scope.effect('second', () => { order.push('second'); });

    expect(await scope.dispose()).toEqual({ disposedCount: 5, errors: [] });
    expect(order).toEqual(['drain', 'child b', 'child a', 'second', 'first']);
    const dispose = vi.spyOn(scope, 'dispose');
    await parent.dispose();
    expect(dispose).not.toHaveBeenCalled();
  });

  it('holds concurrent callers until the async disposer finishes exactly once', async () => {
    const scope = new Scope('scope');
    const started = deferred();
    const release = deferred();
    const order: string[] = [];
    const close = vi.fn(async () => {
      started.resolve();
      await release.promise;
      order.push('closed');
    });
    scope.effect('close', close);
    const first = scope.dispose();
    await started.promise;
    const second = scope.dispose().then(result => {
      order.push('returned');
      return result;
    });
    await setImmediate();
    expect(order).toEqual([]);
    release.resolve();
    expect(await first).toEqual({ disposedCount: 1, errors: [] });
    expect(await second).toEqual({ disposedCount: 0, errors: [] });
    expect(order).toEqual(['closed', 'returned']);
    expect(await scope.dispose()).toEqual({ disposedCount: 0, errors: [] });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('waits for an independently disposing child before releasing parent resources', async () => {
    const parent = new Scope('parent');
    const child = parent.fork('child');
    const release = deferred();
    const close = vi.fn();
    child.beforeDispose(() => release.promise);
    parent.effect('close', close);
    const childDone = child.dispose();
    const parentDone = parent.dispose();
    await setImmediate();
    expect(close).not.toHaveBeenCalled();
    release.resolve();
    expect(await childDone).toEqual({ disposedCount: 1, errors: [] });
    expect(await parentDone).toEqual({ disposedCount: 1, errors: [] });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('rejects all registrations immediately and after disposal', async () => {
    const parent = new Scope('parent');
    const release = deferred();
    parent.beforeDispose(() => release.promise);
    const checkClosed = () => {
      expect(parent.isDisposed).toBe(true);
      expect(() => new Scope('child', parent)).toThrow('Cannot attach child scope "child" to disposed parent "parent"');
      expect(() => parent.fork('x')).toThrow('Cannot fork disposed scope "parent"');
      expect(() => parent.effect('x', vi.fn())).toThrow('Cannot attach effect "x" to already-disposed scope "parent"');
      expect(() => parent.beforeDispose(vi.fn())).toThrow('Cannot register drain on a disposed scope');
    };
    const done = parent.dispose();
    checkClosed();
    release.resolve();
    await done;
    checkClosed();
  });

  it('collects drain, child and effect errors while continuing cleanup', async () => {
    const scope = new Scope('scope');
    const close = vi.fn();
    scope.beforeDispose(() => { throw new Error('busy'); });
    scope.fork('child').effect('child close', async () => { throw new Error('locked'); });
    scope.effect('close', close);
    scope.effect('flush', () => { throw new Error('offline'); });
    const first = scope.dispose();
    const second = scope.dispose();
    expect(await first).toEqual({
      disposedCount: 1,
      errors: ['drain: Error: busy', 'child close: locked', 'flush: offline'],
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(await second).toEqual({ disposedCount: 0, errors: [] });
  });
});
