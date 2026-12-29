import { readFile } from 'node:fs/promises';
import { memoryQueryTerms, memoryRelevance, tokenizeForFts } from '@harness/wiki';
import type { HarnessServerApp } from '../app.js';
import type { PortablePluginBundlePackage } from '../plugin-bundle.js';
import { display, positive, type Args } from './args.js';

function memory(app: HarnessServerApp, args: Args) {
  const [action, query] = args.positionals;
  const scope = args.flags.scope;
  if (scope && !['user', 'project', 'workspace', 'session'].includes(scope)) throw Error('Unknown scope ' + scope);
  const cards = app.store.memory.list().filter(card => !scope || scope === card.scope);
  if (action === 'list') {
    display(args, { memories: cards }, cards.map(card => [card.id, card.scope, card.status, card.title].join('  ')));
  } else if (action === 'search' && query?.trim()) {
    // Administrative search spans the same inventory as list, without incrementing agent recall counters
    // or inheriting the five-item prompt limit. Use O-Memory's tokenizer and scoring.
    const limit = positive(args.flags.limit ?? '10', 'limit');
    const terms = memoryQueryTerms(query);
    const ranked = terms.length ? cards.map(card => {
      const tokens = tokenizeForFts([card.title, card.content, card.summary, card.subject, card.predicate, ...card.tags].join(' '));
      return { ...card, score: memoryRelevance(terms, tokens, card.title, card.tags) };
    }).filter(card => card.score > 0).sort((a, b) => b.score - a.score) : [];
    const items = ranked.slice(0, limit);
    display(args, { items, totalMatched: ranked.length }, items.map(card =>
      [card.id, card.scope, card.status, card.title, card.summary].join('  ')));
  } else throw Error('Expected memory list or memory search <query>');
  return 0;
}

export async function ecosystem(app: HarnessServerApp, args: Args) {
  const [action, target, version] = args.positionals;
  if (args.command === 'memory') return memory(app, args);
  if (args.command === 'mcp') {
    if (action !== 'list') throw Error('Expected mcp list');
    const servers = app.mcpManager.listServers().map(({ id, name, transport, enabled, status, tools }) =>
      ({ id, name, transport, enabled, status, tools: tools.length }));
    display(args, { servers }, servers.map(s => [s.id, s.name, s.transport, s.status].join('  ')));
    return 0;
  }

  const manager = app.pluginBundleManager;
  if (action === 'list') {
    const bundles = manager.listBundles();
    const lifecycle = manager.listLifecycle();
    display(args, { bundles, lifecycle }, lifecycle.map(item => [
      item.id, item.activeVersion || '(inactive)', manager.getBundle(item.id)?.lifecycleState,
      item.pendingUpgrade && 'pending approval ' + item.pendingUpgrade.version,
    ].filter(Boolean).join('  ')));
    return 0;
  }
  if (!target?.trim()) throw Error('Expected a bundle file or plugin ID');
  if (action === 'uninstall') {
    if (!app.store.plugins.versions(target).length) throw Error('Unknown bundle ' + target);
    await manager.deleteBundle(target);
    if (manager.getBundle(target) || app.store.plugins.versions(target).length ||
        app.kernel.getPluginState(target) !== 'unmounted') throw Error('Uninstall verification failed');
    display(args, { ok: true, status: 'uninstalled', pluginId: target }, ['Uninstalled ' + target]);
    return 0;
  }

  let id: string;
  let expected: string;
  if (action === 'import') {
    const pkg: PortablePluginBundlePackage = JSON.parse(await readFile(target, 'utf8'));
    const result = await manager.installVersion(pkg, Boolean(args.flags.approve));
    if (result.status !== 'active') {
      const { pluginId, targetVersion, incompatibleReason } = result.preview;
      if (app.store.plugins.version(pluginId, targetVersion).status !== result.status)
        throw Error('Plugin status readback failed');
      display(args, { ok: false, ...result }, [
        [pluginId, targetVersion, result.status, incompatibleReason ?? 'Review permissions and re-import with --approve'].join('  '),
      ]);
      return result.status === 'pending_approval' ? 3 : 1;
    }
    id = pkg.manifest.id;
    expected = pkg.manifest.version;
  } else if (action === 'rollback' && version) {
    await manager.rollback(target, version);
    id = target;
    expected = version;
  } else throw Error('Expected plugins import, rollback <id> <version>, uninstall or list');

  const bundle = manager.getBundle(id);
  const summary = manager.lifecycle(id);
  if (summary.activeVersion !== expected || bundle?.version !== expected ||
      !bundle.enabled || bundle.lifecycleState !== 'mounted') throw Error('Plugin activation verification failed');
  display(args, { ok: true, status: 'active', bundle, summary }, [id + ' ' + expected + ' mounted']);
  return 0;
}
