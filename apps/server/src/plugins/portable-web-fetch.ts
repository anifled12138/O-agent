import { buildWebFetchContract } from '@harness/kernel';
import type { PortablePluginSource } from '../plugin-registry/portable-source.js';

export function webFetchPortableSource(): PortablePluginSource {
  const { name, description, inputSchema, effectClass, permissions } = buildWebFetchContract();
  const entry = 'tools/web-fetch.js';
  return { files: { [entry]: '(args, broker) => broker.hostBridge.web_fetch(args)' }, tools: [{
    name, description, inputSchema, effectClass, entry, tier: 'L3_RELEASE',
    permissions: { ...permissions, fsReadPaths: [], hostBridges: ['web_fetch'] },
    sampleInput: { url: 'https://example.com/' },
  }] };
}
