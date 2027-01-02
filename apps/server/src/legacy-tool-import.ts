// Historical custom_tools importer only. New revisions are owned by PluginBundleManager.
import { computeDigest, type PermissionManifest } from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { HarnessStore, StoredCustomTool } from './store.js';
import type { SecretVault } from '@harness/provider';

export const legacyBundleKey = (id: string) => 'legacy_tool_bundle:' + id;
export function toolSecretKey(id: string, code: string, permissions: PermissionManifest, name: string) {
  return 'toolSecret:' + computeDigest({ id, code, permissions, name });
}

export function readToolSecrets(
  store: HarnessStore, vault: SecretVault | undefined, id: string, code: string, permissions: PermissionManifest,
) {
  const secrets = new Map<string, string>();
  if (!vault) return secrets;
  for (const name of permissions.secretNames) {
    const encrypted = store.getSetting<string>(toolSecretKey(id, code, permissions, name), '');
    if (encrypted) secrets.set(name, vault.decrypt(encrypted));
  }
  return secrets;
}

// Boot migration precedes hydration. A live migration must also replace the
// current hot-swap handler and retain it until the bundle selection commits.
export async function replaceLegacyTool(kernel: Microkernel, tool: StoredCustomTool, select: () => Promise<void>) {
  const lease = kernel.acquireLease();
  try {
    const old = lease.getCapability(tool.id);
    if (!old) return await select();
    if (old.contract.id !== tool.id || old.contract.digest !== tool.digest || old.contract.name !== tool.name)
      throw new Error('旧工具已发生变化，无法迁移');
    if (!await kernel.unregisterCapability(tool.id)) throw new Error('旧工具卸载失败');
    try {
      await select();
    } catch (error) {
      try {
        await kernel.hotSwapCapability({ contract: old.contract, prepare: async () => ({ handler: old.handler }) });
        if (!kernel.listActiveCapabilities().some(c => c.id === tool.id && c.digest === tool.digest))
          throw new Error('旧工具恢复校验失败');
      } catch (restore) {
        throw new AggregateError([error, restore], '迁移失败且无法恢复旧工具 ' + tool.name);
      }
      throw error;
    }
  } finally { await lease.release(); }
}

