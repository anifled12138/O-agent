import { computeDigest, type CapabilityContract } from '@harness/protocol';
import { DomainWikiEngine } from '@harness/wiki';
import type { KernelPlugin } from '@harness/kernel';
import type { ExperienceNote, HarnessStore } from '../store.js';

export type WikiLookup = (query: string, capabilities: CapabilityContract[], remote: boolean) => Promise<ExperienceNote[]>;

// SQLite owns revisions. Build a transient retrieval index for this turn.
export function wikiPlugin(store: HarnessStore, runtimeKind: 'local' | 'cloud'): KernelPlugin {
  return { id: 'core:domain-wiki', name: '领域知识检索', provides: ['wiki.lookup'],
    setup(kernel, scope) {
      kernel.provideService<WikiLookup>(scope, 'wiki.lookup', async (query, caps, remote) => {
        const engine = new DomainWikiEngine(kernel);
        // Preserve legacy environment constraints, but use the reviewed SOP text and lifecycle after import.
        const notes = new Map(store.memory.wikiNotes(store.listNotes())
          .filter(n => n.title.length + n.content.length + 8 <= 3000).map(n => [n.id, n]));
        for (const n of notes.values()) {
          if (remote && (n.envConstraints?.os?.length || n.envConstraints?.runtimeKind?.length)) continue;
          await engine.upsertEntry({
            id: n.id, slug: n.id, title: n.title, intentTags: n.tags, domain: '',
            status: 'stable', branchName: 'main', version: n.version ?? 1, updatedAt: n.updatedAt,
            envConstraints: n.envConstraints ?? {}, preconditions: [], antiPatterns: [], evidenceRefs: [], confidence: 0.8,
            sopSteps: [{ order: 1, title: n.title, goal: n.content, effectClass: 'read_only', dependsOnOrders: [] }],
          });
        }
        const hits = engine.retrieve({ query, topK: 3, availableCapabilities: caps.flatMap(c => [c.name, c.id]),
          env: { os: process.platform, arch: process.arch, runtimeKind, nodeVersion: process.version,
            installedCapabilitiesDigest: computeDigest(caps.map(c => c.digest)) } });
        const selected: ExperienceNote[] = [];
        let remaining = 3000;
        for (const { entry } of hits) {
          const note = notes.get(entry.id)!;
          const size = note.title.length + note.content.length + 8;
          if (size > remaining) continue;
          remaining -= size;
          selected.push(note);
        }
        return selected;
      });
    },
  };
}
