import type { Scope } from './scope.js';

export interface ServiceChangeEvent {
  kind: 'provided' | 'revoked';
  name: string;
}

type ServiceListener = (event: ServiceChangeEvent) => void;

/**
 * Lightweight Scope-bound Service Registry (Space-Axis Composability for Microkernel).
 * - Plugins publish abstract service contracts via `provide(scope, name, impl)` instead of
 *   hard-wiring concrete server classes through constructors.
 * - Disposing a provider's Scope automatically revokes its service without disturbing any
 *   newer replacement instance registered under the same name.
 */
export class ServiceRegistry {
  private readonly services = new Map<string, { instance: unknown; scope: Scope }>();
  private failures = 0;
  get observerFailures() { return this.failures; }
  private readonly listeners = new Set<ServiceListener>();

  provide<T>(scope: Scope, name: string, instance: T): void {
    const key = name.trim();
    if (!key) throw new Error('Service name cannot be empty');
    const entry = { instance, scope };
    this.services.set(key, entry);
    this.notify({ kind: 'provided', name: key });

    scope.effect(`revoke-service:${key}`, () => {
      const current = this.services.get(key);
      if (current === entry) {
        this.services.delete(key);
        this.notify({ kind: 'revoked', name: key });
      }
    });
  }

  get<T>(name: string): T | undefined {
    const entry = this.services.get(name.trim());
    return entry ? (entry.instance as T) : undefined;
  }

  require<T>(name: string): T {
    const val = this.get<T>(name);
    if (val === undefined) {
      throw new Error(`Required kernel service "${name}" is not available`);
    }
    return val;
  }

  has(name: string): boolean {
    return this.services.has(name.trim());
  }

  list(): string[] {
    return Array.from(this.services.keys()).sort();
  }

  listByScope(scope: Scope): string[] {
    const names: string[] = [];
    for (const [name, entry] of this.services.entries()) {
      if (entry.scope === scope) names.push(name);
    }
    return names;
  }

  subscribe(scope: Scope, listener: ServiceListener): () => void {
    this.listeners.add(listener);
    const unsub = () => {
      this.listeners.delete(listener);
    };
    scope.effect('unsubscribe-service-registry', unsub);
    return unsub;
  }

  private notify(event: ServiceChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        void Promise.resolve(listener(event)).catch(() => { this.failures++; });
      } catch {
        this.failures++;
      }
    }
  }
}
