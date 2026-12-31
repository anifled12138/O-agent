import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { presets, resolveSubagentModelRouting as resolve, type Role } from '@harness/agents';
import { defaultWindow, type CompletionRequest, type ModelClient } from '@harness/provider';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { runContexts } from '../src/plugins/meta-tools.js';
import type { ChatSession } from '../src/store.js';

const parent = { providerId: 'main', model: 'flagship' };
const quick = { providerId: 'other', model: 'cloud-flash' };
const expected = { ...quick, selectedModel: quick.model, parentProviderId: parent.providerId,
  parentModel: parent.model, routingReason: 'fast_tier_auto', selectedTier: 'fast', isolatedContext: true };

it.each(['flash', 'mini', 'haiku', 'lite', 'small', 'nano', '35b', 'fast'])('recognizes %s', suffix => {
  const model = 'test-' + suffix;
  expect(resolve(parent, presets[0], [{ ...quick, model }])).toEqual({ ...expected, model, selectedModel: model });
});

it.each<Partial<Role>>([{ writable: true }, presets[1], presets[3], { id: 'coder' }, { id: 'fixer' },
  { id: 'verifier' }, { allowedTools: ['apply_patch'] }, { capabilities: ['edit_file'] },
  { capabilities: ['write_file'] }, { capabilities: ['run_command'] }])('protects %j', role => {
  expect(resolve(parent, { ...presets[0], ...role }, [quick])).toMatchObject({
    ...parent, selectedTier: 'primary', routingReason: 'writable_keeps_primary',
  });
});

it('prefers local tier metadata and never switches an already fast parent', () => {
  const tagged = { ...parent, model: 'custom', tier: 'fast' };
  expect(resolve(parent, presets[0], [quick, tagged]).model).toBe('custom');
  expect(resolve(tagged, presets[0], [quick]).routingReason).toBe('primary_fallback');
  expect(resolve(quick, presets[0], [tagged]).routingReason).toBe('primary_fallback');
  expect(resolve(parent, presets[0], [parent, { ...quick, healthy: false },
    { ...tagged, enabled: false }]).routingReason).toBe('primary_fallback');
});

it('pins override even writable defaults and unavailable pins fail closed', () => {
  const role = { ...presets[1], explicitProviderId: quick.providerId, explicitModel: quick.model };
  expect(resolve(parent, role, [quick])).toMatchObject({ ...quick, routingReason: 'role_explicit' });
  expect(() => resolve(parent, role, [{ ...quick, enabled: false }])).toThrow('unavailable');
});

describe('spawn_subagent', () => {
  let dir: string, app: HarnessServerApp, session: ChatSession, modelClient: ModelClient;
  async function open() {
    app = new HarnessServerApp({ dataDir: dir, runtimeId: 'routing', runtimeKind: 'local',
      runtimeName: 'routing', masterSecret: 'test' });
    await app.init();
    app.asyncCoordinator.setWakeupDispatcher(vi.fn());
  }
  function provider({ providerId: id, model }: typeof parent) {
    return { id, name: id, kind: 'mock' as const, model, baseUrl: 'mock://local',
      contextWindow: defaultWindow('mock', 'mock://local') };
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'v7-routing-'));
    await open();
    app.store.saveProvider(provider(parent), null, true);
    const res = await app.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    session = (await res.json() as { session: ChatSession }).session;
    modelClient = app.resolveModelClientForCli(session.providerId, session.model);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  async function spawn(args: Record<string, unknown>) {
    const { kernel, store, bootstrap, approvalBroker } = app;
    const release = runContexts(kernel).bind('run', {
      session, modelClient, store, kernel, bootstrap, approvalBroker, userContent: 'parent-only',
      signal: new AbortController().signal, emit: vi.fn(), priorMessages: [], excluded: new Set(),
      subagentExtraUsage: { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 },
    });
    const lease = kernel.acquireLease();
    try {
      return (await lease.invoke('spawn_subagent', args, {
        taskId: session.id, sessionId: session.id, runId: 'run', nodeId: 'routing',
        runtimeId: 'routing', workspaceDir: session.workspaceDir, toolCallId: 'spawn',
      })).output;
    } finally { release(); await lease.release(); }
  }

  it('runs the fast client with isolated tool history and preserves the parent prefix', async () => {
    app.store.saveProvider(provider(quick), null);
    await writeFile(join(session.workspaceDir, 'notes.txt'), 'private transcript');
    const before = structuredClone(modelClient.config);
    const host = app.kernel.services.require<{ resolveModelClient(id: string, model: string): ModelClient }>('agents.host');
    const original = host.resolveModelClient;
    const seen: string[] = [];
    vi.spyOn(host, 'resolveModelClient').mockImplementation((id, model) => {
      const client = original(id, model);
      const complete = client.complete.bind(client);
      client.complete = async req => {
        seen.push(JSON.stringify(req.messages));
        const reply = await complete(req);
        return seen.length === 1 ? { ...reply, content: '', finishReason: 'tool_calls',
          toolCalls: [{ id: 'read', name: 'read_file', arguments: { path: 'notes.txt' } }] }
          : { ...reply, content: 'finding' };
      };
      return client;
    });
    const requests: Pick<CompletionRequest, 'messages' | 'tools' | 'promptCacheKey'>[] = [];
    modelClient.streamComplete = async req => {
      const { messages, tools, promptCacheKey } = req;
      requests.push(structuredClone({ messages, tools, promptCacheKey }));
      const response = await modelClient.complete(req);
      return requests.length === 1 ? { ...response, content: '', finishReason: 'tool_calls',
        toolCalls: [{ id: 'spawn', name: 'spawn_subagent', arguments: { task: 'inspect' } }] }
        : { ...response, content: 'done' };
    };
    const { kernel, store, bootstrap, approvalBroker } = app;
    const message = await runRealAgentTurn({ session, modelClient, store, kernel, bootstrap, approvalBroker,
      userContent: 'parent-only', signal: new AbortController().signal, emit: vi.fn() });
    expect(message.run?.status).toBe('completed');
    const result = store.listMessages(session.id).at(-1)!.toolCalls[0].output;
    expect(result).toMatchObject({ status: 'completed', routing: expected, summary: 'finding', modelUsed: quick.model });
    expect(seen[1]).toContain('private transcript');
    expect(seen.join('')).not.toContain('parent-only');
    expect(JSON.stringify(result)).not.toContain('private transcript');
    expect(requests).toHaveLength(2);
    const [first, next] = requests;
    expect(first.promptCacheKey).toBeTruthy();
    expect(next.promptCacheKey).toEqual(first.promptCacheKey);
    // The runtime can append newly exposed tools after the first call.
    for (const [i, tool] of first.tools!.entries()) expect(next.tools![i]).toEqual(tool);
    for (const [i, entry] of first.messages.entries()) expect(next.messages[i]).toEqual(entry);
    expect(JSON.stringify(next.messages)).not.toContain('private transcript');
    expect(modelClient.config).toEqual(before);
    expect(app.store.getSession(session.id)).toMatchObject(parent);
  });

  it('keeps a writable worktree on the parent and honors a distinct provider pin', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: session.workspaceDir, windowsHide: true });
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-qm', 'base');
    app.store.saveProvider(provider(quick), null);
    const pin = { providerId: 'custom', model: 'specialist' };
    app.store.saveProvider(provider(pin), null);
    app.store.agents.saveRole({ id: 'writer', name: 'writer', mode: 'writable_worktree' });
    app.store.agents.saveRole({ id: 'expert', name: 'expert', providerId: pin.providerId });
    const result = await spawn({ tasks: [{ role: 'writer', task: 'inspect' }, { role: 'expert', task: 'inspect' }] });
    try {
      expect(result).toMatchObject({ tasks: [
        { status: 'completed', modelUsed: parent.model, routing: { ...parent, routingReason: 'writable_keeps_primary' } },
        { status: 'completed', modelUsed: pin.model, routing: { ...pin, routingReason: 'role_explicit' } },
      ] });
      const writer = app.store.agents.listTasks(session.id).find(t => t.roleId === 'writer')!;
      expect(writer.diff).toBeDefined();
      expect(JSON.stringify(result)).not.toContain('"diff"');
    } finally {
      for (const t of app.store.agents.listTasks(session.id))
        if (t.worktreePath) git('worktree', 'remove', '--force', t.worktreePath);
    }
  });

  it('routes mixed batches independently and persists async decisions across restart', async () => {
    app.store.saveProvider(provider(quick), null);
    app.store.agents.saveRole({ id: 'coder', name: 'coder' });
    app.store.agents.saveRole({ id: 'pinned', name: 'pin', explicitModel: parent.model });
    const output = await spawn({ async: true, tasks: [{ task: 'inspect' },
      { task: 'plan', role: 'coder' }, { task: 'pinned', role: 'pinned' }] }) as { tasks: { taskId: string }[] };
    expect(output.tasks).toMatchObject([{ routing: expected },
      { routing: { selectedModel: parent.model, routingReason: 'writable_keeps_primary' } },
      { routing: { selectedModel: parent.model, routingReason: 'role_explicit' } }]);
    await vi.waitFor(() => {
      for (const t of output.tasks) expect(app.store.async.getTask(t.taskId)?.status).toBe('completed');
    });
    await app.shutdown();
    await open();
    const tasks = app.store.agents.listTasks(session.id);
    for (const [index, t] of output.tasks.entries()) {
      expect(tasks.find(saved => saved.id === t.taskId)).toMatchObject({
        status: 'completed', modelUsed: index ? parent.model : quick.model,
        routing: expect.objectContaining({ selectedModel: index ? parent.model : quick.model, parentModel: parent.model }),
      });
    }
  });

  it('falls back for a sole model, disabled models, missing upstream and absent credentials', async () => {
    const check = async () => expect(await spawn({ task: 'inspect' })).toMatchObject({
      status: 'completed', modelUsed: parent.model, routing: { routingReason: 'primary_fallback' },
    });
    await check();
    const base = { enabled: true, contextWindow: modelClient.config.contextWindow, supportsVision: false };
    app.store.saveProvider({ ...provider(parent), models: [{ ...base, id: parent.model },
      { ...base, id: 'mini', enabled: false }, { ...base, id: 'flash', missingUpstream: true }] }, null);
    app.store.saveProvider({ ...provider(quick), kind: 'openai', baseUrl: 'https://example.invalid' }, null);
    await check();
  });

  it('rejects invalid pins before any batch member starts', async () => {
    app.store.agents.saveRole({ id: 'bad', name: 'bad', modelId: 'absent' });
    await expect(spawn({ tasks: [{ task: 'one' }, { role: 'bad', task: 'two' }] })).rejects.toThrow('unavailable');
    expect(app.store.agents.listTasks(session.id)).toEqual([]);
  });
});
