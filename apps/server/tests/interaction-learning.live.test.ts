import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createModelClient, loadOrCreateMasterSecret, SecretVault, type ModelClient } from '@harness/provider';
import { ProvidersStore, providerApiKey } from '../src/store-providers.js';
import { HarnessServerApp } from '../src/app.js';
import { runRealAgentTurn } from '../src/agent-runner.js';
import type { ChatSession } from '../src/store.js';

// Opt-in, paid, isolated replay. Never use the default provider or export any
// workspace data, previous chat history, credentials or tools to the evaluation.
function selectedProvider() {
  const dir = process.env.PREFERENCE_PROVIDER_DIR!;
  if (!statSync(join(dir, '.master.key')).isFile()) throw Error('Missing provider configuration');
  const db = new DatabaseSync(join(dir, 'harness.db'), { readOnly: true });
  try {
    const provider = new ProvidersStore(db).listProviders().find(p => !p.isDefault &&
      new URL(p.baseUrl).origin === process.env.PREFERENCE_ORIGIN && p.model === process.env.PREFERENCE_MODEL);
    if (!provider || new URL(provider.baseUrl).protocol !== 'https:') throw Error('Requested provider unavailable');
    const { masterSecret, fallbackSecrets } = loadOrCreateMasterSecret(dir);
    return createModelClient({ ...provider, apiKey: providerApiKey(provider, new SecretVault(masterSecret, fallbackSecrets)) });
  } finally { db.close(); }
}

it.runIf(process.env.PREFERENCE_LIVE === '1')('compares clean and learned sessions on unseen prompts', async () => {
  const { inputs, probes } = JSON.parse(process.env.PREFERENCE_CASE!) as { inputs: string[]; probes: string[] };
  const client = selectedProvider();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'interaction-live-')));
  const workspaceDir = join(root, 'workspace');
  const open = async () => {
    const app = new HarnessServerApp({ dataDir: join(root, 'data'), runtimeId: 'local',
      runtimeKind: 'local', runtimeName: 'replay', masterSecret: 'isolated-test' });
    await app.init();
    return app;
  };
  let app = await open();
  let tokens = 0;
  let expectedAdvice: string[] = [];
  let control = false;
  const create = async (): Promise<ChatSession> => {
    const r = await app.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir }) });
    return (await r.json() as { session: ChatSession }).session;
  };
  async function turn(session: ChatSession, text: string, replay: boolean) {
    const modelClient: ModelClient = { config: client.config, async complete(req) {
      if (req.purpose === 'distillation') {
        const result = await client.complete(req).catch(error => {
          console.log('review error', error instanceof Error ? error.name : 'unknown');
          throw error;
        });
        console.log('review', result.finishReason, result.usage.totalTokens);
        tokens += result.usage.totalTokens;
        // Do not put user evidence in the runner logs.
        return result;
      }
      if (replay) {
        // Seed the two independent events. Classification and routing are under test.
        const nominate = req.messages.at(-1)?.role === 'user';
        return { model: 'replay', content: nominate ? '' : '已收到', finishReason: nominate ? 'tool_calls' : 'stop',
          toolCalls: nominate ? [{ id: 'choice-' + inputs.indexOf(text), name: 'save_memory', arguments: {
            target: 'user', observation: 'choice', content: text, title: '协作选择', section: 'choice-' + inputs.indexOf(text),
          } }] : [], latencyMs: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedPromptTokens: 0 } };
      }
      const prefix = req.messages[0].content;
      expect(prefix).not.toContain(root);
      for (const advice of expectedAdvice) expect(prefix).not.toContain(advice);
      const tail = req.messages.at(-1)!.content;
      const selected = tail.split('\n').filter(line => line.startsWith('["user",') &&
        expectedAdvice.some(advice => line.includes(JSON.stringify(advice))));
      if (control) expect(selected).toEqual([]);
      console.log('loaded', selected.length);
      const result = await client.complete({ messages: [{ role: 'user',
        content: [text, ...selected].join('\n') }], temperature: 0 });
      tokens += result.usage.totalTokens;
      return result;
    } };
    const result = await runRealAgentTurn({ session, userContent: text, directChat: true,
      modelClient, kernel: app.kernel, store: app.store, bootstrap: app.bootstrap, hooks: app.runtimeHooks,
      approvalBroker: app.approvalBroker, signal: new AbortController().signal, emit() {} });
    expect(result.run?.status).toBe('completed');
    return result.content;
  }
  try {
    const source = await create();
    for (const text of inputs) await turn(source, text, true);
    await app.shutdown();
    app = await open();
    const cards = app.store.memory.list().filter(c => c.inference && c.status === 'active');
    expectedAdvice = cards.map(c => c.content);
    console.log('learned', expectedAdvice, cards.map(c => c.inference?.policy?.active));
    expect(cards.length).toBeGreaterThan(0);
    for (const probe of probes) console.log('with memory', await turn(await create(), probe, false));
    app.store.memory.revokeSessionDerived(source.id);
    control = true;
    expect(app.store.memory.list()).toEqual([]);
    for (const probe of probes) console.log('control', await turn(await create(), probe, false));
    console.log('tokens', tokens);
  } finally {
    await app.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
