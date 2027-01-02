import { computeDigest, type CapabilityContract, type PluginPublicSettingsView } from '@harness/protocol';
import type { KernelPlugin, Microkernel, executeWebFetch } from '@harness/kernel';
import { HostResourceBroker, runBrokeredCapability, runPureFragment } from '@harness/sandbox';
import type { SecretVault } from '@harness/provider';
import type { HarnessStore } from './store.js';
import { bundleSecretKey } from './plugin-bundle-grants.js';
import { toolEffectClass } from './tool-manager-definitions.js';
import { dependency, validateField } from './plugins/extensions/track9-plugin-lifecycle.js';
import type { InternalBundleRecord } from './plugin-bundle-types.js';

// A pinned TurnLease can outlive a mount, even across a rollback to the same version.
class Release {
  private inFlight = 0;
  private drained?: Promise<void>;
  private wake?: () => void;

  async execute<T>(work: () => Promise<T>) {
    if (this.drained) throw new Error('Plugin release is draining or retired');
    this.inFlight++;
    try {
      return await work();
    } finally {
      if (--this.inFlight === 0) this.wake?.();
    }
  }

  drain(id: string, timeoutMs: number) {
    // All waiters share one deadline. After it, workers retain their own sandbox timeouts.
    return this.drained ??= new Promise<void>(resolve => {
      if (!this.inFlight) return resolve();
      const timer = setTimeout(() => {
        console.warn('Plugin drain timed out', id, this.inFlight);
        this.wake?.();
      }, timeoutMs);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }
}

export class BundleRuntime {
  private readonly releases = new Map<string, Release>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly store: HarnessStore,
    private readonly bundles: ReadonlyMap<string, InternalBundleRecord>,
    private readonly vault?: SecretVault,
    private readonly drainTimeoutMs = 5000,
  ) {
    if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 0 || drainTimeoutMs > 2147483647)
      throw new Error('Invalid plugin drain timeout');
  }

  private get dao() { return this.store.plugins; }

  async unmount(id: string) {
    await this.releases.get(id)?.drain(id, this.drainTimeoutMs);
    const report = await this.kernel.unmountPlugin(id);
    if (report.errors.length || this.kernel.getPluginState(id) !== 'unmounted')
      throw new Error('卸载插件失败：' + report.errors.join(', '));
    return report.suspendedDependents;
  }

  requireBundle(id: string) {
    const rec = this.bundles.get(id);
    if (!rec) throw new Error('插件包不存在');
    return rec;
  }

  getSettings(id: string): PluginPublicSettingsView {
    const schema = structuredClone(this.requireBundle(id).manifest.settingsSchema ?? []);
    const saved = this.dao.settings(id);
    const values: PluginPublicSettingsView['values'] = {};
    const secretHints: PluginPublicSettingsView['secretHints'] = {};
    for (const field of schema) {
      const key = field.key;
      if (field.type === 'secret') {
        const consumers = this.requireBundle(id).toolSources.filter(t => t.permissions.secretNames.includes(key));
        const configured = consumers.length ? consumers.every(t => !!saved.encrypted[bundleSecretKey(t.spec.name, t.sourceCode, t.permissions, key)]) : !!saved.encrypted[key];
        secretHints[key] = configured ? { configured: true, hint: '••••••••' } : { configured: false };
      } else {
        const value = saved.values[key] ?? field.default;
        if (value !== undefined) values[key] = value;
      }
    }
    return { pluginId: id, schema, values, secretHints, updatedAt: saved.updatedAt };
  }

  putSettings(id: string, values: Record<string, unknown>, secrets: Record<string, unknown> = {}) {
    const { schema } = this.getSettings(id);
    for (const [secret, data] of [[false, values], [true, secrets]] as const) {
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          Object.keys(data).some(k => !schema.some(f => f.key === k && (f.type === 'secret') === secret)))
        throw new Error('未知字段或 secret 分区错误');
    }
    const next = this.dao.settings(id);
    for (const f of schema) {
      const k = f.key;
      if (f.type === 'secret') {
        delete next.values[k];
        const rawSecret = Object.hasOwn(secrets, k) ? secrets[k] :
          next.encrypted[k] ? this.vault?.decrypt(next.encrypted[k]) : undefined;
        const value = rawSecret === null ? undefined : rawSecret;
        validateField(f, value);
        if (value === '' || value === undefined) {
          delete next.encrypted[k];
          for (const binding of Object.keys(next.encrypted)) if (binding.startsWith('grant:' + encodeURIComponent(k) + ':')) delete next.encrypted[binding];
        }
        else {
          if (!this.vault || typeof value !== 'string') throw new Error('插件密钥不可用');
          next.encrypted[k] = this.vault.encrypt(value);
          if (this.vault.decrypt(next.encrypted[k]) !== value) throw new Error('密钥加密校验失败');
        }
      } else {
        const value = Object.hasOwn(values, k) ? values[k] : f.default;
        validateField(f, value);
        if (value === undefined) delete next.values[k];
        else next.values[k] = value as string | number | boolean;
      }
    }
    for (const item of this.requireBundle(id).toolSources) {
      for (const name of item.permissions.secretNames) {
        if (!Object.hasOwn(secrets, name)) continue;
        const binding = bundleSecretKey(item.spec.name, item.sourceCode, item.permissions, name);
        if (next.encrypted[name]) next.encrypted[binding] = next.encrypted[name];
        else delete next.encrypted[binding];
      }
    }
    return this.dao.atomic(() => {
      this.dao.saveSettings(id, next);
      return this.getSettings(id);
    });
  }

  private async invokeRelease(rec: InternalBundleRecord, item: InternalBundleRecord['toolSources'][number],
    contract: CapabilityContract, ctx: Parameters<typeof executeWebFetch>[1], args: Record<string, unknown>) {
    const { id } = rec.manifest;
    const { schema, values, secretHints } = this.getSettings(id);
    const secrets = new Map<string, string>();
    const { encrypted } = this.dao.settings(id);
    for (const name of item.permissions.secretNames) {
      const binding = bundleSecretKey(item.spec.name, item.sourceCode, item.permissions, name);
      if (!encrypted[binding]) continue;
      if (!this.vault) throw Error('Plugin vault unavailable');
      secrets.set(name, this.vault.decrypt(encrypted[binding]));
    }
    for (const field of schema) {
      const key = field.key;
      if (field.type !== 'secret') validateField(field, values[key]);
      else {
        if (field.required && !secretHints[key].configured) throw new Error('插件密钥尚未配置');
        const binding = bundleSecretKey(item.spec.name, item.sourceCode, item.permissions, key);
        if (item.permissions.secretNames.includes(key) && encrypted[binding]) {
          if (!this.vault) throw new Error('插件 Vault 不可用');
          const value = this.vault.decrypt(encrypted[binding]);
          validateField(field, value);
          secrets.set(key, value);
        }
      }
    }
    this.assertHostBridgeGrant(rec);
    const broker = new HostResourceBroker(contract.id, ctx.workspaceDir, item.permissions, secrets, undefined,
      item.permissions.hostBridges?.includes('web_fetch') ? {
        webFetch: (input, signal) => {
          this.assertHostBridgeGrant(rec);
          const execute = this.kernel.services.require<typeof executeWebFetch>('host.web_fetch');
          return execute(input, { ...ctx, signal: ctx.signal && signal ? AbortSignal.any([ctx.signal, signal]) : signal ?? ctx.signal });
        },
      } : undefined);
    // JSON worker transfer drops frozen descriptors. Freeze the scalar-only schema
    // snapshot inside the worker. Only the broker receives the scoped secret map.
    const sourceCode = schema.length ? `(input, broker) => {
      const settings = Object.freeze(input.settings);
      const nextInput = Object.freeze({ ...input, settings });
      return (\n${item.sourceCode}\n)(nextInput, Object.freeze({ ...broker, settings }), settings);
    }` : item.sourceCode;
    try {
      const result = await runBrokeredCapability({ sourceCode, broker,
        input: schema.length ? { ...args, settings: values } : args,
        timeoutMs: item.permissions.timeoutMs, maxMemoryMb: item.permissions.maxMemoryMb, signal: ctx.signal });
      if (secrets.size) {
        const serialized = JSON.stringify(result.output);
        for (const value of secrets.values()) {
          if (serialized.includes(JSON.stringify(value).slice(1, -1))) throw new Error('密钥回显');
        }
      }
      return result;
    } catch (err) {
      if (secrets.size) throw new Error('插件执行失败或输出包含受保护的密钥');
      throw err;
    }
  }

  assertHostBridgeGrant(rec: InternalBundleRecord) {
    const allowed = this.store.getSetting<string[]>('plugin_host_bridge:' + rec.manifest.id, []);
    for (const item of rec.toolSources) if (item.permissions.hostBridges?.length && !allowed.includes(item.spec.name))
      throw new Error('Host bridge permission denied: verified system fork required');
  }

  async mountRecord(rec: InternalBundleRecord, suspended = false, deferred = false): Promise<() => void> {
    let publish: () => void = () => { throw Error('Plugin setup did not run'); };
    this.assertHostBridgeGrant(rec);
    const plugin: KernelPlugin = {
      id: rec.manifest.id,
      name: rec.manifest.name,
      requires: rec.manifest.requires?.map(raw => dependency(raw).id),
      setup: (kernel, scope) => {
        const { id } = rec.manifest;
        const release = new Release();
        this.releases.set(id, release);
        // Also cover dependency suspension and direct kernel shutdown.
        scope.beforeDispose(() => release.drain(id, this.drainTimeoutMs));
        scope.effect('forget-release', () => {
          if (this.releases.get(id) === release) this.releases.delete(id);
        });
        publish = () => {
          for (const item of rec.toolSources) {
            const { spec, sourceCode, permissions } = item;
            const now = new Date().toISOString();
            const tier = spec.tier ?? 'L1_FRAGMENT';
            if (tier === 'L2_CAPSULE') {
              // A portable manifest alone cannot confer local replay verification.
              const proof = computeDigest({ tier, name: spec.name, version: rec.manifest.version, sourceCode, permissions });
              if (!this.store.getSetting('verified:' + proof, false))
                throw new Error('L2 工具缺少本地回放验证记录');
            }
            const contract: CapabilityContract = {
              id: `bundle.${rec.manifest.id}.${spec.name}`,
              name: spec.name,
              version: rec.manifest.version,
              tier,
              exposure: 'deferred',
              digest: computeDigest({ version: rec.manifest.version, bundleId: rec.manifest.id, name: spec.name, sourceCode, permissions }),
              runtimeScope: 'portable',
              effectClass: spec.effectClass ?? toolEffectClass(tier, permissions),
              description: spec.inputSchema ? spec.description : `[插件包:${rec.manifest.name}] ${spec.description}`,
              tags: ['plugin-bundle', rec.manifest.id, tier.toLowerCase()],
              inputSchema: spec.inputSchema ?? { type: 'object' },
              outputSchema: { type: 'object' },
              permissions,
              status: 'active',
              sourceCode,
              evidenceCount: 1,
              createdAt: now,
              updatedAt: now,
            };

            kernel.registerScopedCapability(scope, contract, (args, ctx) => release.execute(async () => {
              if (this.bundles.get(id) !== rec || kernel.getPluginState(id) !== 'mounted')
                throw new Error('插件版本已失效');
              const res = tier === 'L3_RELEASE'
                ? await this.invokeRelease(rec, item, contract, ctx, args)
                : await runPureFragment({
                    sourceCode,
                    input: args,
                    timeoutMs: permissions.timeoutMs,
                    maxMemoryMb: permissions.maxMemoryMb,
                  });
              if (permissions.hostBridges?.includes('web_fetch')) {
                const { output, summary, artifactOutput } = res.output;
                if (!output || typeof output !== 'object' || Array.isArray(output) || typeof summary !== 'string' ||
                    (artifactOutput !== undefined && typeof artifactOutput !== 'string')) throw new Error('Invalid web_fetch result');
                return { output: output as Record<string, unknown>, summary, artifactOutput };
              }
              return { output: res.output, summary: `调用插件包工具 ${spec.name} (${res.durationMs}ms)` };
            }));
          }
          const active = kernel.listActiveCapabilities();
          for (const item of rec.toolSources) {
            const contract = active.find(c => c.id === `bundle.${id}.${item.spec.name}`);
            if (contract?.version !== rec.manifest.version || contract.sourceCode !== item.sourceCode ||
                computeDigest(contract.permissions) !== computeDigest(item.permissions))
              throw Error('Published capability readback failed');
          }
        };
        if (!deferred) publish();
      },
    };
    await this.kernel.mountPlugin(plugin);
    const expected = suspended ? 'suspended' : 'mounted';
    const active = this.kernel.listActiveCapabilities();
    if (this.kernel.getPluginState(plugin.id) !== expected || (!suspended && !deferred && rec.toolSources.some(item =>
        !active.some(c => c.id === `bundle.${plugin.id}.${item.spec.name}` && c.name === item.spec.name &&
          c.version === rec.manifest.version && c.status === 'active' && c.sourceCode === item.sourceCode)))) {
      await this.unmount(plugin.id);
      throw new Error('内核挂载状态校验失败');
    }
    return publish;
  }
}
