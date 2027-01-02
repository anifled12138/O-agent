import { parseReflection, traceForReflection } from '@harness/runtime';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { ConversationScope } from '@harness/runtime';
import { DatabaseSync } from 'node:sqlite';
import { AsyncTaskStore } from '../src/store-async.js';
import { runSmartDag } from '../src/plugins/dag-runtime.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { SteeringMessage } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';
import { steeringHistory, steeringStream } from '../../web/src/components/steeringTimeline.js';
import type { StoredMessage as ChatMessageItem } from '../src/store.js';
import type { StreamEvent } from '../src/agent-runner.js';

it('keeps the same segments live and on replay without duplicating tools or checkpoint actions', () => {
  const input: ChatMessageItem = { id: 'a', sessionId: 's', role: 'user', content: 'ask', createdAt: '', toolCalls: [] };
  const users = [input, { ...input, id: 'b' }, { ...input, id: 'c' }];
  const answer: ChatMessageItem = { ...input, role: 'assistant', id: 'answer', checkpointId: 'checkpoint',
    content: '看📂继续', reasoning: '甲乙', steeringCuts: [
      { id: 'b', text: 3, reasoning: 1, tools: 1 }, { id: 'c', text: 3, reasoning: 1, tools: 1 },
    ], toolCalls: [3, 5].map((text, i) => ({ id: String(i), name: 'read_file', args: {}, status: 'done',
      position: { text, reasoning: i + 1 } })) };
  const live = steeringStream(users, answer);
  const replay = steeringHistory([...users, answer]);
  expect([...live.history, live.draft]).toEqual(replay);
  expect(replay.map(m => m.content)).toEqual(['ask', '看📂', 'ask', '', 'ask', '继续']);
  expect(replay.flatMap(m => m.toolCalls.map(t => t.id))).toEqual(['0','1']);
  expect(replay.at(-1)?.toolCalls[0].position).toEqual({ text: 2, reasoning: 1 });
  expect(replay.filter(m => m.checkpointId).map(m => m.id)).toEqual(['answer']);
  expect(steeringHistory([input, answer])).toEqual([input, answer]);
});

let dir: string, id: string, server: HarnessServerApp, client: MockModelClient;
async function open() {
  server = new HarnessServerApp({ dataDir: dir, runtimeId: 'test', runtimeName: 'test', runtimeKind: 'local',
    masterSecret: 'test-secret-12345678' });
  Object.assign(server, { resolveModelClient: () => client });
  await server.init();
}
function request(route: string, method = 'GET', data?: object) {
  return server.app.request('/api/v2/sessions' + (id ? '/' + id : '') + route, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
}
async function steer(content: string, mode = 'steer') {
  const response = await request('/steer', 'POST', { mode, content });
  expect(response.status).toBe(200);
  return ((await response.json()) as { item: SteeringMessage }).item;
}
async function detail() {
  return (await request('')).json() as Promise<{ activeRunId: string | null; pendingSteering: SteeringMessage[];
    messages: ChatMessageItem[] }>;
}
it('retries the original question once per request after consecutive first-step provider rejections', async () => {
  const turns: string[][] = [];
  client.streamComplete = async req => {
    turns.push(req.messages.filter(m => m.role === 'user').map(m => String(m.content).split('\n')[0]));
    if (turns.length <= 2) throw Object.assign(new Error('Provider HTTP 400'), { status: 400 });
    return client.complete(req);
  };
  await chat();
  for (let i = 0; i < 2; i++) {
    const response = await request('/chat', 'POST', {
      content: '请基于已有执行轨迹、工作区现状和检查点，从中断处继续完成剩余任务。', taskMode: 'continue',
    });
    await response.text();
  }
  expect(turns).toEqual([['initial'], ['initial'], ['initial']]);
  expect((await detail()).messages.at(-1)?.content).toBe('done');
});

it('routes answers, evidence and edits independently within one session', async () => {
  server.store.allowWorkspaceAuto(id);
  const prompts: string[] = [];
  const actions = [undefined, 'glob_files', undefined, 'glob_files', 'write_file', undefined, undefined];
  client.streamComplete = async req => {
    const action = actions[prompts.length];
    // Phase guidance belongs to the active query, never a fake user turn after a tool result.
    if ([2,4,5].includes(prompts.length)) expect(req.messages.at(-1)?.role).toBe('tool');
    prompts.push(req.messages.findLast(m => m.role === 'user')!.content);
    const reply = await client.complete(req);
    if (!action) return reply;
    return { ...reply, content: '', finishReason: 'tool_calls', toolCalls: [{
      id: 'action-' + prompts.length, name: action, arguments: action === 'write_file'
        ? { path: 'answer.txt', content: 'verified' } : { pattern: '*.txt' },
    }] };
  };
  const lifecycle = (events: StreamEvent[]) => events.map(e => e.type)
    .filter(type => type === 'checkpoint' || type === 'verification_completed');
  expect(lifecycle(await chat('解释系统数据的含义'))).toEqual([]);
  expect(lifecycle(await chat('查一下有哪些文本文件'))).toEqual([]);
  expect(prompts[2]).toContain('查证阶段');
  const delivery = await chat('查完创建 answer.txt');
  expect(lifecycle(delivery)).toEqual(['checkpoint', 'verification_completed']);
  expect(prompts[4]).toContain('查证阶段');
  const expected = new ConversationScope(async () => {});
  await expected.requireDelivery();
  expect(prompts[5]).toContain(expected.guidance);
  expect(prompts[5]).not.toContain('查证阶段');
  expect(await readFile(path.join(server.store.getSession(id)!.workspaceDir, 'answer.txt'), 'utf8')).toBe('verified');
  expect(delivery.find(e => e.type === 'verification_completed')?.report.status).toBe('passed');
  server.acceptanceContract.upsertContract(id, { goal: 'old delivery', requiredFiles: ['obsolete.txt'] });
  server.acceptanceContract.markStatus(id, 'satisfied');
  expect(lifecycle(await chat('上面那个概念再解释一下'))).toEqual([]);
  expect(prompts).toHaveLength(7);
  expect(prompts[6]).not.toContain('old delivery');
});

it('reopens verified candidates, narrows schemas, restores discovery, and retires a method only after verification', async () => {
  const workspace = server.store.getSession(id)!.workspaceDir;
  const base = client.complete.bind(client);
  const decisions = [undefined, 'keep', 'drop', undefined];
  const histories: unknown[][] = [];
  let step = 0;
  const schemas: string[][] = [];
  client.complete = async req => {
    const result = await base(req);
    if (req.purpose !== 'distillation') return result;
    histories.push(JSON.parse(req.messages.at(-1)!.content).methods ?? []);
    const action = decisions.shift();
    return { ...result, content: JSON.stringify({depth:'low', authority:'change', tools:'workspace',
      acceptance:'outcome', review: action && {index:0, action}}) };
  };
  client.streamComplete = async req => {
    const reply = await base(req);
    const tools = req.tools?.map(t => t.name) ?? [];
    const turn = histories.length;
    if (!step) schemas.push(tools);
    step++;
    if (turn === 2 && step === 1) return { ...reply, content:'', finishReason:'tool_calls',
      toolCalls:[{id:'discover',name:'tool_search',arguments:{query:'glob_files'}}] };
    if (turn === 2 && step === 2) schemas.push(tools);
    if (step === (turn === 2 ? 2 : 1)) return { ...reply, content:'', finishReason:'tool_calls',
      toolCalls:[{id:'save'+turn,name:'write_file',arguments:{path:'result'+turn+'.txt', content:'verified'}}] };
    return reply;
  };
  for (const content of ['source','reuse','retire','fresh']) {
    step = 0;
    server.store.allowWorkspaceAuto(id);
    await (await request('/chat','POST',{content,effort:'adaptive'})).text();
    if (content === 'source') { await server.shutdown(); await open(); }
    if (content === 'reuse') {
      const rows = server.store.runtime.reflectionMethods(workspace);
      expect(rows[0]?.method.reuse?.tokens).toBeGreaterThan(0);
      expect(server.store.runtime.reflectionMethods(workspace+'-other')).toEqual([]);
      expect(server.store.runtime.recordMethod(workspace,'stale',undefined,
        { ...rows[0],revision: rows[0].source })).toBe('stale');
    }
    if (content === 'retire') expect(server.store.runtime.reflectionMethods(workspace)).toEqual([]);
  }
  expect(histories.map(h => h.length)).toEqual([0,1,1,0]);
  expect(schemas[1]).toContain('tool_search');
  expect(schemas[1]).not.toContain('glob_files');
  expect(schemas[2]).toContain('glob_files');
  expect(schemas.at(-1)).toContain('glob_files');
  server.store.memory.revokeSessionDerived(id);
  expect(server.store.runtime.reflectionMethods(workspace)).toEqual([]);
});

it('links successful observations only to currently visible skill candidates', () => {
  const tools = new Set(['resource']);
  const trace = traceForReflection('failed', ['public', 'hidden', 'denied'].map(resourceName => ({
    toolName: 'resource', argsDigest: '', resourceName, status: resourceName === 'denied' ? 'denied' : 'done',
  })), tools, [{ name: 'public' }, { name: 'denied' }], tools);
  expect(trace.referencedSkills).toEqual(['public']);
  expect(JSON.stringify(trace)).not.toContain('hidden');
});

it('projects only anonymous evidence and discards speculation on a new intent', () => {
  const trace = traceForReflection('failed', [
    { toolName: 'read_file', argsDigest: 'secret', status: 'error' },
    { toolName: 'read_file', argsDigest: 'secret', status: 'done' },
    { toolName: 'private-extension', argsDigest: 'key', status: 'denied' },
  ], new Set(['read_file']));
  expect(JSON.stringify(trace)).not.toMatch(/private-extension|secret|key/);
  expect(trace.tools[0]).toMatchObject({ errors: 1, recovered: 1, repeatedInputs: 1 });
  const advice = { evidence: ['read_file'], finding: 'one error', adjustment: 'inspect first', check: 'verify' };
  expect(parseReflection({ ...advice, evidence: ['invented'] }, [trace])).toBeUndefined();
  const scope = new ConversationScope(async () => {});
  scope.router = { prior: [trace], skills: [], load: async () => '' };
  scope.reflection = parseReflection(advice, [trace]);
  expect(scope.reflection).toEqual(advice);
  scope.steer('new direction');
  expect(scope.reflection ?? scope.router.prior).toBeUndefined();
});

it('uses the previous real execution in one adaptive request and respects a learning pause', async () => {
  const create = client.complete.bind(client);
  const probes: string[] = [], prompts: string[] = [];
  client.complete = async req => {
    const base = await create(req);
    if (req.purpose !== 'distillation') return base;
    probes.push(req.messages.at(-1)!.content);
    return { ...base, content: JSON.stringify({ depth: 'low', tools: 'workspace', authority: 'read', acceptance: 'answer',
      reflection: { evidence: ['read_file'], finding: 'one failure', adjustment: 'PROBE_METHOD', check: 'verify' } }) };
  };
  client.streamComplete = async req => {
    prompts.push(req.messages.map(m => m.content).join(' '));
    const base = await create(req);
    if (prompts.length === 1) return { ...base, content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'missing', name: 'read_file', arguments: { path: 'PRIVATE_FILE.txt' } }] };
    return base;
  };
  server.store.allowWorkspaceAuto(id);
  for (const content of ['first', 'second', 'paused']) {
    if (content === 'paused') server.store.memory.updatePrivacySettings({ autoLearnPaused: true });
    await (await request('/chat', 'POST', { content, effort: 'adaptive' })).text();
  }
  expect(probes).toHaveLength(3);
  expect(probes[1]).toContain('read_file');
  expect(probes[1]).not.toContain('PRIVATE_FILE');
  expect(probes[2]).not.toContain('"prior"');
  expect(prompts.some(t => t.includes('PROBE_METHOD'))).toBe(true);
  expect(prompts.at(-1)).not.toContain('PROBE_METHOD');
});

it('applies adaptive decisions to real model envelopes, skill reads and approval', async () => {
  const skills = path.join(dir, 'skills', 'trace');
  await mkdir(skills, { recursive: true });
  await writeFile(path.join(skills, 'SKILL.md'), '---\nname: trace\ndescription: >-\n  Trace a value\n  across layers.\n---\nBODY_SENTINEL');
  const create = client.complete.bind(client);
  const plans = [
    { depth: 'high', tools: 'none', authority: 'read', acceptance: 'answer' },
    { depth: 'low', tools: 'workspace', authority: 'read', acceptance: 'evidence', skill: 'trace' },
  ];
  const probes: string[] = [];
  client.complete = async req => {
    const base = await create(req);
    if (req.purpose !== 'distillation') return base;
    probes.push(req.messages.at(-1)!.content);
    return { ...base, content: JSON.stringify(plans.shift()) };
  };
  Object.assign(client.config, { effort: 'auto', limits: { reasoning: true, efforts: ['low', 'high'] } });
  const requests: { text: string; effort?: string; tools: string[] }[] = [];
  client.streamComplete = async req => {
    requests.push({ text: req.messages.map(m => m.content).join(' '), effort: req.effort, tools: req.tools?.map(t => t.name) ?? [] });
    const base = await create(req);
    if (requests.length === 2) return { ...base, content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'bad', name: 'write_file', arguments: { path: 'blocked.txt', content: 'bad' } }] };
    if (requests.length === 3) return { ...base, content: '', finishReason: 'tool_calls',
      toolCalls: [{ id: 'read', name: 'glob_files', arguments: { pattern: '*' } }] };
    return base;
  };
  server.store.allowWorkspaceAuto(id);
  for (const content of ['short', 'long']) {
    await (await request('/chat', 'POST', { content, effort: 'adaptive' })).text();
  }
  expect(probes).toHaveLength(2);
  expect(probes[0]).toContain('Trace a value across layers.');
  expect(probes.join('')).not.toContain('BODY_SENTINEL');
  expect(requests[0]).toMatchObject({ effort: 'high', tools: [] });
  expect(requests[0].text).not.toContain('BODY_SENTINEL');
  expect(requests[1].text).toContain('BODY_SENTINEL');
  expect(requests[1].effort).toBe('low');
  expect(requests[1].tools).not.toContain('write_file');
  expect(requests[2].text).toContain('permission_denied');
  expect(requests).toHaveLength(4);
});

it('asks for missing outcome evidence without treating an inspection as a write', async () => {
  const complete = client.complete.bind(client);
  client.complete = async req => {
    const base = await complete(req);
    return req.purpose === 'distillation' ? { ...base, content: JSON.stringify({
      depth: 'medium', tools: 'workspace', authority: 'read', acceptance: 'outcome',
    }) } : base;
  };
  const prompts: string[] = [];
  client.streamComplete = async req => {
    prompts.push(req.messages.map(m => m.content).join(' '));
    const base = await complete(req);
    return prompts.length === 2 ? { ...base, finishReason: 'tool_calls', content: '',
      toolCalls: [{ id: 'inspect', name: 'glob_files', arguments: { pattern: '*.txt' } }] } : base;
  };
  const response = await request('/chat', 'POST', { content: '实测文件是否存在，不要修改', effort: 'adaptive' });
  const events = await response.text();
  expect(prompts).toHaveLength(3);
  expect(prompts[1]).toContain('尚未观察到与目标相关的证据');
  expect(events).not.toContain('"type":"checkpoint"');
});

async function chat(content = 'initial') {
  const response = await request('/chat', 'POST', { content });
  const text = await response.text();
  expect(response.status).toBe(200);
  return text.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.substring('data:'.length)) as StreamEvent);
}
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'steering-'));
  client = new MockModelClient(() => ({ content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock',
    latencyMs: 1, usage: { promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0, totalTokens: 2 } }));
  await open();
  id = '';
  id = ((await (await request('', 'POST', { title: 'test' })).json()) as { session: { id: string } }).session.id;
});
afterEach(async () => {
  await server.shutdown();
  await rm(dir, { recursive: true, force: true });
});

it('filters telemetry, checks revisions, preserves edits on restart and withdraws only pending user input', async () => {
  for (const mode of ['unknown', null, false, '']) {
    expect((await request('/steer', 'POST', { mode, content: 'bad' })).status).toBe(400);
  }
  expect((await request('/steer', 'POST', { mode: 'interrupt', content: 'idle' })).status).toBe(409);
  const item = await steer('first');
  const route = '/steer/' + item.id;
  expect(await (await request(route, 'PATCH', { content: 'edited', mode: 'follow_up', expectedRevision: 1 })).json())
    .toMatchObject({ item: { id: item.id, content: 'edited', mode: 'follow_up', revision: 2 } });
  expect((await request(route, 'PATCH', { mode: 'steer', expectedRevision: 1 })).status).toBe(409);
  expect((await request(route, 'DELETE', { expectedRevision: 1 })).status).toBe(409);
  expect((await request(route, 'PATCH', { mode: 'steer', expectedRevision: 2 })).status).toBe(200);
  await server.shutdown();
  await open();
  const task = server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
  expect(await detail()).toMatchObject({ activeRunId: null, pendingSteering: [{ id: item.id, mode: 'steer',
    content: 'edited', revision: 3, priority: 0 }] });
  expect((await request('/steer/' + task.id, 'PATCH', { content: 'no' })).status).toBe(404);
  expect((await request('/steer/' + task.id, 'DELETE')).status).toBe(404);
  expect(await (await request(route, 'DELETE', { expectedRevision: 3 })).json()).toEqual({ ok: true, deletedId: item.id, pending: [] });
  expect((await request(route, 'DELETE')).status).toBe(404);
  expect(server.runManager.listPendingSteering(id)).toMatchObject([{ id: task.id, source: 'async' }]);
});

it('retains the answer to a last-second progress inquiry after reload without another inference', async () => {
  let requests = 0;
  client.streamComplete = async req => {
    if (++requests === 1) await steer('现在做到哪了');
    return client.complete(req);
  };
  const events = await chat();
  expect(requests).toBe(1);
  const done = events.find(e => e.type === 'done');
  expect(done?.message.content).toBe('done');
  expect(done?.message.steeringCuts?.[0].progress).toContain('当前步骤');
  const shown = steeringHistory((await detail()).messages);
  expect(shown.map(m => m.content.trim())).toEqual(['initial', 'done', '现在做到哪了', expect.stringContaining('当前步骤')]);
});

it('commits a single visible bubble with the steering turn and emits it before injection', async () => {
  let item!: SteeringMessage;
  client.streamComplete = async req => {
    if (!item) {
      item = await steer('change course');
      server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
    }
    return client.complete(req);
  };
  const events = await chat();
  const users = events.filter(e => e.type === 'user_message');
  expect(users.map(e => e.message.content)).toEqual(['initial', 'change course']);
  expect(users[1].message.id).toBe(item.id);
  expect(users[1].steering).toBe(true);
  const done = events.find(e => e.type === 'done');
  expect(done?.message.steeringCuts).toMatchObject([{ id: item.id, tools: 0 }]);
  expect(events.indexOf(users[1])).toBeLessThan(events.findIndex(e => e.type === 'steering_injected'));
  expect(events).toContainEqual(expect.objectContaining({ type: 'steering_queue_updated', pending: [item] }));
  expect(server.store.runtime.listTurnsBySession(id, -1).filter(t => t.id === item.id)).toMatchObject([{ role: 'steering' }]);
  expect((await request('/steer/' + item.id, 'PATCH', { content: 'late' })).status).toBe(409);
  expect((await request('/steer/' + item.id, 'DELETE')).status).toBe(409);
  await server.shutdown();
  await open();
  for (const view of [await detail(), await detail()]) {
    expect(view.messages.filter(m => m.role === 'user').map(m => m.id)).toEqual(users.map(e => e.message.id));
    expect(view.pendingSteering).toEqual([]);
    expect(view.messages.at(-1)?.steeringCuts).toEqual(done?.message.steeringCuts);
    const shown = steeringHistory(view.messages);
    expect(shown.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(shown[1].content.trim()).toBe('done');
    expect(shown[3].content.trim()).toBe('done');
  }
});

it.each([false, true])('interrupts streaming after durable enqueue, promotion=%s', async promote => {
  const prompts: string[] = [];
  let target: string | null = null;
  let old: SteeringMessage | undefined;
  let response!: Response;
  let aborted = false;
  client.streamComplete = async (req, callbacks) => {
    prompts.push(req.messages.at(-1)!.content.split('\n\n[本轮参考上下文')[0]);
    if (prompts.length === 1) {
      callbacks.onTextDelta?.('partial');
      target = (await detail()).activeRunId;
      await steer('ordinary', 'follow_up');
      if (promote) old = await steer('urgent');
      const stale = await request('/steer', 'POST', { mode: 'interrupt', content: 'wrong', expectedRunId: 'stale' });
      if (stale.status !== 409) throw new Error('Unexpected stale interrupt');
      response = old
        ? await request('/steer/' + old.id + '/interrupt', 'POST', { expectedRunId: target, expectedRevision: old.revision })
        : await request('/steer', 'POST', { mode: 'interrupt', content: 'urgent', expectedRunId: target });
      aborted = !!req.signal?.aborted;
      req.signal!.throwIfAborted();
    }
    return client.complete(req);
  };
  const events = await chat();
  expect(response.status).toBe(200);
  const data = await response.json() as { item: SteeringMessage };
  expect(data).toMatchObject({ interruptedRunId: target, delivery: 'interrupting',
    pending: [{ content: 'urgent', priority: 1, revision: promote ? 2 : 1 }, { content: 'ordinary' }] });
  if (old) expect(data.item.id).toBe(old.id);
  expect(aborted).toBe(true);
  expect(events).toContainEqual(expect.objectContaining({ type: 'run_status', runId: target }));
  expect(events.at(-1)).toMatchObject({ type: 'done', runStatus: 'cancelled' });
  // Each completed run can synchronously dispatch the next queued turn.
  while (server.runManager.isRunning(id)) {
    const current = server.runManager.subscribe(id, () => {});
    try {
      await current.promise;
    } finally {
      current.unsubscribe();
    }
  }
  expect(prompts).toEqual(['initial', 'urgent', 'ordinary']);
  expect((await detail()).messages.filter(m => m.role === 'user')).toMatchObject([
    { content: 'initial' }, { id: data.item.id, content: 'urgent' }, { content: 'ordinary' },
  ]);
  expect(server.store.runtime.getActiveLease(id)).toBeFalsy();
});

it('stops without resuming and leaves async notifications intact', async () => {
  const run = server.runManager.startRun(id, ({ signal }) => new Promise<void>(resolve =>
    signal.addEventListener('abort', () => resolve(), { once: true })));
  await steer('later', 'follow_up');
  await steer('now');
  server.store.async.enqueueInbox({ sessionId: id, sourceTaskId: 't', kind: 'timer_fired', message: 'tick' });
  await request('/stop', 'POST');
  await run.promise;
  expect(server.runManager.canDispatch(id)).toBe(false);
  expect(server.runManager.listPendingSteering(id)).toMatchObject([{ source: 'async' }]);
  expect(await detail()).toMatchObject({ messages: [], activeRunId: null, pendingSteering: [] });
});

it('rolls back delivery, turn and bubble together when bubble readback fails', async () => {
  const item = await steer('rollback');
  const save = server.store.saveMessage.bind(server.store);
  const spy = vi.spyOn(server.store, 'saveMessage').mockImplementation(message => {
    save(message.id === item.id ? { ...message, content: 'corrupted' } : message);
  });
  const events = await chat();
  spy.mockRestore();
  expect(events.some(e => e.type === 'user_message' && e.message.id === item.id)).toBe(false);
  expect(events.some(e => e.type === 'steering_injected')).toBe(false);
  expect(server.store.runtime.listTurnsBySession(id, -1).some(t => t.id === item.id)).toBe(false);
  expect((await detail()).messages.some(m => m.id === item.id)).toBe(false);
  expect((await detail()).pendingSteering).toEqual([item]);
});

it('promotes late input after cleanup and rejects changes during admission', async () => {
  const manager = server.runManager;
  let late!: SteeringMessage;
  const run = manager.startRun(id, async () => {
    late = manager.steer(id, 'late');
  });
  await run.promise;
  const route = '/steer/' + late.id;
  expect((await request(route, 'PATCH', { content: 'too late' })).status).toBe(409);
  expect((await request(route, 'DELETE')).status).toBe(409);
  await manager.subscribe(id, () => {}).promise;
  expect((await detail()).messages.filter(m => m.role === 'user')).toMatchObject([{ id: late.id, content: 'late' }]);
  expect(manager.listUserPendingSteering(id)).toEqual([]);
});

it('waits for executor cleanup and retains the priority row when reconciliation blocks dispatch', async () => {
  const manager = server.runManager;
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const run = manager.startRun(id, async () => cleanup);
  const item = await steer('first');
  const route = '/steer/' + item.id + '/interrupt';
  const blocked = vi.spyOn(server.store.runtime, 'pendingEffects').mockReturnValue(
    [{ id: 'unresolved' }] as ReturnType<typeof server.store.runtime.pendingEffects>);
  try {
    expect((await request(route, 'POST', { expectedRevision: 2 })).status).toBe(409);
    expect(run.abortController.signal.aborted).toBe(false);
    expect((await request(route, 'POST', { expectedRevision: 1 })).status).toBe(200);
    expect(run.abortController.signal.aborted).toBe(true);
    expect(manager.getActiveRunId(id)).toBe(run.runId);
    expect(blocked).not.toHaveBeenCalled();
  } finally {
    release();
    await run.promise;
    blocked.mockRestore();
  }
  expect(manager.isRunning(id)).toBe(false);
  expect(await detail()).toMatchObject({ messages: [], pendingSteering: [{ id: item.id, priority: 1 }] });
  manager.resumePending(id);
  await manager.subscribe(id, () => {}).promise;
  expect((await detail()).messages[0]).toMatchObject({ id: item.id, content: 'first' });
});

it('migrates the original inbox idempotently and rejects a stale acceptance snapshot', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
      source_task_id TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, delivered_at TEXT, created_at TEXT NOT NULL);
      INSERT INTO session_inbox VALUES('old','session','','steer','original',NULL,'created')`);
    const store = new AsyncTaskStore(db);
    expect(store.listUserPendingSteering('session')).toMatchObject([{ id: 'old', revision: 1, priority: 0 }]);
    store.updateUserSteering('session', 'old', { content: 'new' });
    const reopened = new AsyncTaskStore(db);
    const write = vi.fn();
    expect(() => reopened.steeringInbox().accept('session', ['old'], write, new Map([['old', 1]]))).toThrow(/changed/);
    expect(write).not.toHaveBeenCalled();
    expect(reopened.listUserPendingSteering('session')).toMatchObject([{ id: 'old', revision: 2, content: 'new' }]);
  } finally {
    db.close();
  }
});

it('consumes steering once on the DAG parent and carries it into dependent nodes', async () => {
  const session = server.store.getSession(id)!;
  session.planSteps = [
    { id: 'A', title: 'first', goal: 'first', status: 'pending' },
    { id: 'B', title: 'next', goal: 'next', status: 'pending', dependsOn: ['A'] },
  ];
  server.store.saveSession(session);
  const item = await steer('shared constraint');
  const consumed = vi.fn();
  const seen: string[][] = [];
  client.streamComplete = async req => {
    seen.push(req.messages.map(m => m.content));
    return client.complete(req);
  };
  const result = await runSmartDag({ sessionId: id, workspaceDir: session.workspaceDir, kernel: server.kernel,
    systemPrompt: 'test', userPrompt: 'plan', modelClient: client, steeringQueue: server.runManager.steeringQueue,
    onSteeringConsumed: consumed }, server.store);
  expect(result.run.status).toBe('completed');
  expect(consumed).toHaveBeenCalledTimes(1);
  expect(seen).toHaveLength(2);
  for (const messages of seen) expect(messages.filter(text => text.includes(item.content))).toHaveLength(1);
  expect(server.store.runtime.listTurnsByRun(result.run.id).filter(t => t.role === 'steering'))
    .toMatchObject([{ id: item.id, stepId: 'A' }]);
});
