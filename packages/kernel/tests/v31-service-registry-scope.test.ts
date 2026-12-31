import { describe, expect, it, vi } from 'vitest';
import { Scope } from '../src/scope.js';
import { ServiceRegistry, type ServiceChangeEvent } from '../src/service-registry.js';

describe('ServiceRegistry scope ownership', () => {
  it('rejects a disposed provider without publishing a service or event', async () => {
    const registry = new ServiceRegistry();
    const provider = new Scope('provider');
    const observer = new Scope('observer');
    const listener = vi.fn();
    registry.subscribe(observer, listener);
    await provider.dispose();

    expect(() => registry.provide(provider, 'svc', {})).toThrow(/disposed/);
    expect(registry.has('svc')).toBe(false);
    expect(registry.list()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    await observer.dispose();
  });

  it('keeps the live instance and its revocation when a replacement is rejected', async () => {
    const registry = new ServiceRegistry();
    const live = new Scope('live');
    const rejected = new Scope('rejected');
    const instance = {};
    registry.provide(live, 'svc', instance);
    const listener = vi.fn();
    registry.subscribe(live, listener);
    await rejected.dispose();

    expect(() => registry.provide(rejected, ' svc ', {})).toThrow(/disposed/);
    expect(registry.require('svc')).toBe(instance);
    expect(registry.listByScope(live)).toEqual(['svc']);
    expect(listener).not.toHaveBeenCalled();
    await live.dispose();
    expect(registry.has('svc')).toBe(false);
  });

  it('never calls a listener rejected by a disposed scope', async () => {
    const registry = new ServiceRegistry();
    const observer = new Scope('observer');
    const provider = new Scope('provider');
    const listener = vi.fn();
    await observer.dispose();

    expect(() => registry.subscribe(observer, listener)).toThrow(/disposed/);
    registry.provide(provider, 'svc', {});
    await provider.dispose();
    expect(listener).not.toHaveBeenCalled();
  });

  it('revokes a replacement only when its own provider is disposed', async () => {
    const registry = new ServiceRegistry();
    const observer = new Scope('observer');
    const original = new Scope('original');
    const replacement = new Scope('replacement');
    const events: ServiceChangeEvent[] = [];
    registry.subscribe(observer, event => { events.push(event); });
    const first = {};
    const second = {};

    registry.provide(original, ' svc ', first);
    expect(registry.get('svc')).toBe(first);
    registry.provide(replacement, 'svc', second);
    await original.dispose();
    expect(registry.get('svc')).toBe(second);
    expect(registry.listByScope(replacement)).toEqual(['svc']);
    await replacement.dispose();
    expect(registry.list()).toEqual([]);
    expect(events).toEqual([
      { kind: 'provided', name: 'svc' },
      { kind: 'provided', name: 'svc' },
      { kind: 'revoked', name: 'svc' },
    ]);
    await observer.dispose();
  });
});
