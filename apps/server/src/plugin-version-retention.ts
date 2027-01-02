import { isDeepStrictEqual } from 'node:util';
import type { PluginVersionRetentionPolicy, PluginVersionRetentionRule, PluginVersionRetentionUpdate } from '@harness/protocol';
import type { HarnessStore } from './store.js';

const key = 'plugin_version_retention_policy';
export function defaultRetentionPolicy(): PluginVersionRetentionPolicy {
  // User-editable product defaults, not runtime ceilings. Normal archives are opt-in.
  return { global: { autoMarkTargets: ['broken', 'unsatisfactory'], gracePeriodHours: 168,
    keepArchivedCount: 2, promptWhenArchivedExceeds: 5, autoPurgeExpired: true,
    source: 'default', updatedAt: new Date(0).toISOString() }, overrides: {}, dismissedAtCount: {} };
}

export function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object');
}
export function nonnegative(value: unknown, name: string, integer = false): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value)))
    throw Error(name + ' must be a nonnegative ' + (integer ? 'safe integer' : 'number'));
}
export function deletionTime(hours: number, now = new Date()) {
  nonnegative(hours, 'gracePeriodHours');
  if (hours === 0) return undefined;
  // Date's representable range, rather than an invented policy ceiling, bounds timestamps.
  const date = new Date(now.getTime() + hours * 60 * 60 * 1000);
  if (!Number.isFinite(date.getTime())) throw Error('gracePeriodHours exceeds the Date timestamp range');
  return date.toISOString();
}

function validateRule(rule: unknown): asserts rule is Partial<PluginVersionRetentionRule> {
  object(rule);
  const keys = ['autoMarkTargets', 'gracePeriodHours', 'keepArchivedCount', 'promptWhenArchivedExceeds',
    'autoPurgeExpired', 'source', 'updatedAt', 'note'];
  for (const name of Object.keys(rule)) if (!keys.includes(name)) throw Error('Unknown retention field: ' + name);
  if ('autoMarkTargets' in rule && (!Array.isArray(rule.autoMarkTargets) ||
      rule.autoMarkTargets.some(t => !['broken', 'unsatisfactory', 'excess_archived'].includes(t)) ||
      new Set(rule.autoMarkTargets).size !== rule.autoMarkTargets.length)) throw Error('Invalid autoMarkTargets');
  if ('gracePeriodHours' in rule) deletionTime(rule.gracePeriodHours as number);
  for (const name of ['keepArchivedCount', 'promptWhenArchivedExceeds'])
    if (name in rule) nonnegative(rule[name], name, true);
  if ('autoPurgeExpired' in rule && typeof rule.autoPurgeExpired !== 'boolean') throw Error('Invalid autoPurgeExpired');
  if ('source' in rule && !['default', 'settings', 'modal', 'chat_rule'].includes(String(rule.source))) throw Error('Invalid source');
  if ('updatedAt' in rule && (typeof rule.updatedAt !== 'string' || !Number.isFinite(Date.parse(rule.updatedAt)))) throw Error('Invalid updatedAt');
  if ('note' in rule && typeof rule.note !== 'string') throw Error('Invalid note');
}

export class VersionRetentionPolicyStore {
  constructor(private readonly store: HarnessStore) {}
  get(): PluginVersionRetentionPolicy {
    const policy = this.store.getSetting(key, defaultRetentionPolicy());
    object(policy); validateRule(policy.global); object(policy.overrides); object(policy.dismissedAtCount);
    for (const field of Object.keys(defaultRetentionPolicy().global))
      if (!Object.hasOwn(policy.global, field)) throw Error('Missing retention field: ' + field);
    for (const rule of Object.values(policy.overrides)) validateRule(rule);
    for (const count of Object.values(policy.dismissedAtCount)) nonnegative(count, 'dismissedAtCount', true);
    return policy;
  }
  effective(id: string): PluginVersionRetentionRule {
    const policy = this.get();
    return { ...policy.global, ...(Object.hasOwn(policy.overrides, id) ? policy.overrides[id] : {}) };
  }
  private save(policy: PluginVersionRetentionPolicy) {
    return this.store.plugins.atomic(() => {
      this.store.setSetting(key, policy);
      const saved = this.get();
      if (!isDeepStrictEqual(saved, policy)) throw Error('Retention policy readback failed');
      return saved;
    });
  }
  update(patch: PluginVersionRetentionUpdate) {
    object(patch);
    for (const name of Object.keys(patch)) if (!['reset', 'global', 'overrides'].includes(name)) throw Error('Unknown policy field: ' + name);
    if ('reset' in patch && typeof patch.reset !== 'boolean') throw Error('Invalid reset');
    if (patch.reset && (patch.global || patch.overrides)) throw Error('reset cannot be combined with updates');
    if (patch.reset) return this.save(defaultRetentionPolicy());
    const policy = this.get();
    const stamp = (rule: Partial<PluginVersionRetentionRule>) => ({ ...rule,
      source: rule.source ?? 'settings' as const, updatedAt: new Date().toISOString() });
    if (patch.global !== undefined) {
      validateRule(patch.global);
      policy.global = { ...policy.global, ...stamp(patch.global) };
    }
    if (patch.overrides !== undefined) {
      object(patch.overrides);
      for (const [id, rule] of Object.entries(patch.overrides)) {
        if (!id || ['__proto__', 'constructor', 'prototype'].includes(id)) throw Error('Invalid plugin id');
        if (rule === null) delete policy.overrides[id];
        else { validateRule(rule); policy.overrides[id] = stamp(rule); }
      }
    }
    return this.save(policy);
  }
  dismiss(id: string, count: number) {
    nonnegative(count, 'count', true);
    const policy = this.get();
    Object.defineProperty(policy.dismissedAtCount, id, { value: count, enumerable: true, configurable: true, writable: true });
    return this.save(policy);
  }
}
