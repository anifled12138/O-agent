import { computeDigest, type CapabilityContract } from '@harness/protocol';
import { DomainWikiEngine } from '@harness/wiki';
import type { KernelPlugin } from '@harness/kernel';
import type { ExperienceNote, HarnessStore } from '../store.js';

export type WikiLookup = (query: string, capabilities: CapabilityContract[], remote: boolean) => Promise<ExperienceNote[]>;

// Keep local and remote indexes separate. Share in-flight rebuilds for the same revision.
export function wikiPlugin(store: HarnessStore, runtimeKind: 'local' | 'cloud'): KernelPlugin {
  return { id: 'core:domain-wiki', name: '领域知识检索', provides: ['wiki.lookup'],
    setup(kernel, scope) {
      const cache = new Map<boolean, { revision: string; index: ReturnType<typeof build> }>();
      async function build(remote: boolean) {
        const engine = new DomainWikiEngine(kernel);
        // Preserve legacy environment constraints, but use the reviewed SOP text and lifecycle after import.
        const notes = new Map(store.memory.wikiNotes(store.listNotes())
          .map(n => [n.id, n]));
        for (const n of notes.values()) {
          if (remote && (n.envConstraints?.os?.length || n.envConstraints?.runtimeKind?.length)) continue;
          await engine.upsertEntry({
            id: n.id, slug: n.id, title: n.title, intentTags: n.tags, domain: '',
            status: 'stable', branchName: 'main', version: n.version ?? 1, updatedAt: n.updatedAt,
            envConstraints: n.envConstraints ?? {}, preconditions: [], antiPatterns: [], evidenceRefs: [], confidence: 0.8,
            sopSteps: [{ order: 1, title: n.title, goal: n.content, effectClass: 'read_only', dependsOnOrders: [] }],
          });
        }
        return { engine, notes };
      }
      kernel.provideService<WikiLookup>(scope, 'wiki.lookup', async (query, caps, remote) => {
        const revision = store.memory.wikiRevision();
        let cached = cache.get(remote);
        if (cached?.revision !== revision) {
          const index = build(remote);
          cached = { revision, index };
          cache.set(remote, cached);
          index.catch(() => { if (cache.get(remote)?.index === index) cache.delete(remote); });
        }
        const { engine, notes } = await cached.index;
        const hits = engine.retrieve({ query, availableCapabilities: caps.flatMap(c => [c.name, c.id]),
          env: { os: process.platform, arch: process.arch, runtimeKind, nodeVersion: process.version,
            installedCapabilitiesDigest: computeDigest(caps.map(c => c.digest)) } });
        return hits.map(({ entry }) => structuredClone(notes.get(entry.id)!));
      });
    },
  };
}
