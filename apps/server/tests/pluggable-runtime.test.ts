import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Microkernel, type KernelPlugin } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import {
  createRuntimeStrategyRegistry, linearRuntimeStrategy, runAgentRuntime,
  type RuntimeStrategyRegistryPort,
} from '@harness/runtime';
import { runRealAgentTurn, type StreamEvent } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import type { ChatSession } from '../src/store.js';

const api = '/api/v2/runtime-strategies';
let server: HarnessServerApp;
let dataDir: string;

async function start() {
  server = new HarnessServerApp({
    dataDir, runtimeId: 'runtime-test', runtimeName: 'test', runtimeKind: 'local', masterSecret: 'test-only',
  });
  await server.init();
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pluggable-runtime-'));
  await start();
});

afterEach(async () => {
  await server.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

function registry() {
  return server.kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry')!;
}

function select(strategyId: unknown) {
  return server.app.request(api + '/default', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ strategyId }),
  });
}

function reply(content: string) {
  return new MockModelClient(() => ({
    content, toolCalls: [], model: 'mock', finishReason: 'stop', latencyMs: 1,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedPromptTokens: 0 },
  }));
}

const echoPlugin: KernelPlugin = {
  id: 'ext:echo', name: 'Echo',
  async setup(kernel) {
    const strategies = kernel.getService<RuntimeStrategyRegistryPort>('runtime.registry')!;
    await Promise.resolve();
    strategies.register({
      descriptor: { id: 'custom-echo', name: 'Echo', description: 'Echo the prompt', capabilities: {} },
      run: params => runAgentRuntime({ ...params, modelClient: reply('echo: ' + params.userPrompt) }),
    });
  },
};

async function turn(events: StreamEvent[] = []) {
  const response = await server.app.request('/api/v2/sessions', { method: 'POST', body: '{}' });
  const { session } = await response.json() as { session: ChatSession };
  return {
    session, kernel: server.kernel, store: server.store, bootstrap: server.bootstrap,
    approvalBroker: server.approvalBroker, modelClient: reply('host'), userContent: 'hello',
    signal: AbortSignal.timeout(10000), emit: (event: StreamEvent) => { events.push(event); },
  };
}

it('lists mounted engines, honors a per-turn override and removes DAG immediately on disable', async () => {
  const response = await server.app.request(api);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    defaultStrategyId: 'react-linear',
    strategies: [{ id: 'react-linear', capabilities: { streaming: true } }, { id: 'react-dag' }],
  });
  const params = { ...await turn(), runtimeStrategyId: 'react-dag' };
  const result = await runRealAgentTurn(params);
  expect(result).toMatchObject({ runtimeStrategyId: 'react-dag', content: 'host', run: { status: 'completed' } });
  expect(registry().resolve().descriptor.id).toBe('react-linear');
  await server.pluginCenter.togglePlugin('core:runtime-dag', false);
  expect(registry().get('react-dag')).toBeUndefined();
  expect((await select('react-dag')).status).toBe(404);
  await expect(runRealAgentTurn(params)).rejects.toThrow('react-dag');
  expect(server.store.listMessages(params.session.id)).toHaveLength(2);
  await server.pluginCenter.togglePlugin('core:runtime-linear', false);
  await expect(runRealAgentTurn(await turn())).rejects.toThrow('react-linear');
});

it('restores a plugin preference after restart and persists the selected strategy’s actual reply', async () => {
  await server.kernel.mountPlugin(echoPlugin);
  const selected = await select('custom-echo');
  expect(selected.status).toBe(200);
  expect(await selected.json()).toMatchObject({
    ok: true, defaultStrategyId: 'custom-echo',
    strategies: expect.arrayContaining([expect.objectContaining({ id: 'custom-echo' })]),
  });
  await server.shutdown();
  await start();
  expect(await (await server.app.request(api)).json()).toMatchObject({ defaultStrategyId: 'custom-echo' });
  expect(() => registry().resolve()).toThrow('custom-echo');
  await server.kernel.mountPlugin(echoPlugin);
  const events: StreamEvent[] = [];
  const params = await turn(events);
  const result = await runRealAgentTurn(params);
  expect(result).toMatchObject({ content: 'echo: hello', runtimeStrategyId: 'custom-echo', run: { status: 'completed' } });
  expect(events.at(-1)).toMatchObject({ type: 'done', runtimeStrategyId: 'custom-echo', runId: result.run!.id });
  await server.kernel.unmountPlugin(echoPlugin.id);
  expect(registry().get('custom-echo')).toBeUndefined();
  expect((await select('custom-echo')).status).toBe(404);
  expect((await select('missing')).status).toBe(404);
  await expect(runRealAgentTurn(params)).rejects.toThrow('custom-echo');
  expect((await select('react-linear')).status).toBe(200);
  await server.shutdown();
  await start();
  expect(registry().resolve().descriptor.id).toBe('react-linear');
  expect(server.store.listMessages(params.session.id)).toMatchObject([
    { role: 'user', content: 'hello' }, { role: 'assistant', id: result.id, content: 'echo: hello' },
  ]);
  expect(server.store.runtime.getRun(result.run!.id)).toMatchObject({
    finalMessageId: result.id, generation: { runtimeStrategyId: 'custom-echo' },
  });
  expect(server.kernel.events.getTaskEvents(params.session.id)).toContainEqual(expect.objectContaining({
    kind: 'task.created', payload: expect.objectContaining({ runId: result.run!.id, runtimeStrategyId: 'custom-echo' }),
  }));
});

it('rolls back a mismatched settings readback and keeps executing the previous strategy', async () => {
  expect((await select(1)).status).toBe(400);
  expect((await select('react-dag')).status).toBe(200);
  server.store.getRawDb().exec(`CREATE TRIGGER corrupt_strategy AFTER UPDATE ON app_settings
    WHEN NEW.key = 'default_runtime_strategy' BEGIN
      UPDATE app_settings SET value_json = '"missing"' WHERE key = NEW.key;
    END`);
  expect((await select('react-linear')).status).toBe(500);
  expect(server.store.getSetting('default_runtime_strategy', null)).toBe('react-dag');
  expect((await runRealAgentTurn(await turn())).runtimeStrategyId).toBe('react-dag');
});

it('cleans up failed setup and registrations made on dependency resume', async () => {
  await expect(server.kernel.mountPlugin({
    ...echoPlugin, async setup(kernel, scope) {
      await echoPlugin.setup(kernel, scope);
      throw new Error('setup failed');
    },
  })).rejects.toThrow('setup failed');
  expect(registry().get('custom-echo')).toBeUndefined();
  await server.kernel.mountPlugin({ ...echoPlugin, requires: ['ext:dependency'] });
  await server.kernel.mountPlugin({ id: 'ext:dependency', name: 'dependency', setup() {} });
  expect(registry().get('custom-echo')).toBeDefined();
  await server.kernel.unmountPlugin('ext:dependency');
  expect(registry().get('custom-echo')).toBeUndefined();
});

it('does not dispatch a strategy unloaded during async context assembly', async () => {
  const scope = await server.kernel.mountPlugin(echoPlugin);
  const params = await turn();
  server.kernel.provideService(server.kernel.rootScope, 'prompt.contributor.memory', async () => {
    await scope.dispose();
  });
  await expect(runRealAgentTurn({ ...params, runtimeStrategyId: 'custom-echo' }))
    .rejects.toThrow('custom-echo');
  expect(registry().get('custom-echo')).toBeUndefined();
  expect(server.store.listMessages(params.session.id).some(m => m.role === 'assistant')).toBe(false);
  expect(server.store.getSession(params.session.id)?.status).toBe('error');
});

it('uses the linear fallback only on a bare kernel and rejects unknown overrides', async () => {
  const kernel = new Microkernel('bare');
  try {
    const params = { ...await turn(), kernel };
    await expect(runRealAgentTurn({ ...params, runtimeStrategyId: 'unknown' })).rejects.toThrow('unknown');
    expect((await runRealAgentTurn(params)).runtimeStrategyId).toBe('react-linear');
  } finally {
    await kernel.shutdown();
  }
});

it('rejects duplicate registrations and makes stale disposers harmless after remount', () => {
  const strategies = createRuntimeStrategyRegistry();
  const remove = strategies.register(linearRuntimeStrategy);
  expect(() => strategies.register(linearRuntimeStrategy)).toThrow();
  expect(() => strategies.setDefaultId('missing')).toThrow('missing');
  remove();
  strategies.register(linearRuntimeStrategy);
  remove();
  expect(strategies.resolve()).toBe(linearRuntimeStrategy);
});
