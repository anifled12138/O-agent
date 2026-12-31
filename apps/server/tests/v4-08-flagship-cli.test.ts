import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventStore } from '@harness/kernel';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HarnessStore } from '../src/store.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
let dir: string;
let workspace: string;
let server: Server | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'v408-'));
  workspace = join(dir, 'workspace');
  await mkdir(workspace);
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await promisify(server.close.bind(server))();
    server = undefined;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

function database<T>(fn: (store: HarnessStore) => T) {
  const store = new HarnessStore(join(dir, 'harness.db'));
  try { return fn(store); }
  finally { store.close(); }
}

async function cli(args: string[], stdin = '', expectedCode = 0) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/server/src/cli.ts', ...args], {
    cwd: root, windowsHide: true, timeout: 25_000,
    env: {
      ...process.env, TSX_TSCONFIG_PATH: join(root, 'tsconfig.typecheck.json'),
      HARNESS_DATA_DIR: dir, HARNESS_EVAL_DIR: '', HARNESS_MASTER_SECRET: 'cli-test-only',
      OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', ANTHROPIC_API_KEY: '',
    },
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(stdin);
  const [code, signal] = await once(child, 'close');
  expect(code, [args.join(' '), signal, stdout, stderr].join('\n')).toBe(expectedCode);
  return stdout;
}

interface RequestBody {
  model: string;
  reasoning_effort?: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
}

async function mockModel(firstTool?: 'list_files' | 'run_command') {
  const requests: RequestBody[] = [];
  server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    const body: RequestBody = JSON.parse(raw);
    requests.push(body);
    const isCompaction = !body.stream || Boolean(body.messages.at(-1)?.content?.includes('<summary>'));
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: 'durable summary' }, finish_reason: 'stop' }] }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    function send(delta: object, finish_reason: string | null) {
      res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
    }
    if (isCompaction) {
      send({ content: '<summary>durable summary</summary>' }, 'stop');
    } else if (firstTool && requests.length === 1) {
      const input = firstTool === 'list_files' ? { path: '.' } : { command: 'node --version' };
      send({ tool_calls: [{ index: 0, id: 'call_1', type: 'function',
        function: { name: firstTool, arguments: JSON.stringify(input) } }] }, 'tool_calls');
    } else {
      send({ content: 'answer ' }, null);
      send({ content: 'received' }, 'stop');
    }
    res.end('data: {"choices":[],"usage":{"prompt_tokens":32,"completion_tokens":4,"total_tokens":36}}\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP listener');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  database(store => {
    const model = { id: 'test-model', enabled: true, contextWindow: 128000, supportsReasoning: true, supportsVision: false };
    store.modelPolicy('openai-compatible', baseUrl, model, { reasoning: true, efforts: ['low', 'high'] });
    store.saveProvider({ id: 'local', name: 'Local', kind: 'openai-compatible', baseUrl,
      model: model.id, models: [model], contextWindow: model.contextWindow }, null, true);
  });
  return requests;
}

it('diagnoses a fresh DB and detects an altered event chain and broken SQLite file', async () => {
  expect(JSON.parse(await cli(['doctor', '--json'], '', 1))).toMatchObject({ dbExists: false, ok: false });
  database(() => {});
  expect(JSON.parse(await cli(['doctor', '--json']))).toMatchObject({
    dbExists: true, dbOk: true, eventChainValid: true, ok: true, providerCount: 0,
  });
  database(store => {
    new EventStore('test', store.createEventJournal()).append({ taskId: 't', kind: 'task.created', payload: {} });
    store.getRawDb().exec("UPDATE events SET digest='bad'");
  });
  expect(JSON.parse(await cli(['doctor', '--reconcile', '--json'], '', 1))).toMatchObject({
    dbOk: true, eventChainValid: false, ok: false,
  });
  await writeFile(join(dir, 'harness.db'), 'invalid sqlite file');
  expect(JSON.parse(await cli(['doctor', '--json'], '', 1))).toMatchObject({ dbOk: false, ok: false });
});

it('streams every tool and text event, combines piped context and verifies the persisted run', async () => {
  const requests = await mockModel('list_files');
  await writeFile(join(workspace, 'fixture.txt'), 'fixture');
  const output = await cli(['run', '--workspace', workspace, '--provider', 'local', '--model', 'test-model',
    '--effort', 'high', '--prompt', 'review', '--jsonl'], 'diff --git a/demo\n+你好\n');
  const frames = output.trim().split('\n').map(line => JSON.parse(line));
  expect(requests[0]).toMatchObject({ model: 'test-model', reasoning_effort: 'high' });
  expect(requests[0].messages.at(-1)?.content).toMatch(/review[\s\S]*diff --git a\/demo\n\+你好/);
  expect(requests[1].messages.some(m => m.role === 'tool' && m.content.includes('fixture.txt'))).toBe(true);
  expect(frames.find(f => f.type === 'tool_start').tool).toMatchObject({ name: 'list_files', status: 'running' });
  expect(frames.find(f => f.type === 'tool_result').tool.status).toBe('done');
  expect(frames.filter(f => f.type === 'text_delta').map(f => f.delta)).toEqual(['answer ', 'received']);
  const done = frames.at(-1);
  expect(done).toMatchObject({ type: 'done', runStatus: 'completed', sessionId: expect.any(String) });
  const { runs } = JSON.parse(await cli(['runs', '--session', done.sessionId]));
  expect(runs[0]).toMatchObject({ id: done.runId, status: 'completed', finalMessageId: done.message.id });
  expect(database(store => store.getSession(done.sessionId)?.workspaceDir)).toBe(workspace);
});

it('takes a task solely from stdin and exits 2 on a real step budget stop', async () => {
  const requests = await mockModel('list_files');
  const output = JSON.parse(await cli(['run', '--workspace', workspace, '--json', '--max-steps', '1'],
    'inspect workspace', 2));
  expect(requests).toHaveLength(1);
  expect(requests[0].messages.at(-1)?.content).toContain('inspect workspace');
  expect(output).toMatchObject({ ok: false, status: 'budget_exhausted' });
  expect(database(store => store.runtime.getRun(output.runId)?.status)).toBe('budget_exhausted');
});

it('replays a piped chat across processes and persists real compaction', async () => {
  const requests = await mockModel();
  const output = await cli(['chat', '--workspace', workspace], '/status\nremember cobalt\n/status\n/exit\n');
  expect(output).toContain('Provider local / test-model');
  expect(output).toContain('Messages 2 | Tokens 36');
  expect(output).toContain('answer received');
  const id = output.match(/Session (\S+)/)?.[1];
  if (!id) throw Error('Missing session ID');
  const result = JSON.parse(await cli(['resume', id, '--prompt', 'which color?', '--json']));
  expect(result).toMatchObject({ sessionId: id, ok: true });
  expect(requests[1].messages.filter(m => m.role !== 'system').map(m => m.content.split('\n\n[本轮参考上下文')[0])).toEqual([
    'remember cobalt', 'answer received', 'which color?',
  ]);
  expect(await cli(['chat', '--resume', id], '/compact\n/quit\n')).toMatch(/Compacted, saved \d+ estimated tokens/);
  expect(database(store => store.getSession(id)?.compactedSummary)).toContain('durable summary');
  await cli(['run', '--session', id, '--prompt', 'recap', '--json']);
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('durable summary');
});

it('denies a terminal approval on piped EOF and returns control to the model', async () => {
  const requests = await mockModel('run_command');
  const out = await cli(['chat', '--workspace', workspace], 'check version\n');
  expect(out).toContain('[y/N] N (non-interactive)');
  expect(out).toContain('[call] run_command');
  expect(out).toContain('[tool] run_command');
  expect(requests[1].messages.find(m => m.role === 'tool')?.content).toMatch(/拒绝|denied/i);
});

it('mounts packed releases, recovers a failed switch, rolls back and uninstalls across restarts', async () => {
  const pack = join(root, 'examples/plugin-bundles/pack.mjs');
  const id = 'official:service-health-monitor';
  async function packed(name: string) {
    const { stdout } = await promisify(execFile)(process.execPath, [pack, name], { windowsHide: true });
    const file = join(dir, name + '.json');
    await writeFile(file, stdout);
    return file;
  }
  const first = await packed('service-health-monitor');
  const next = await packed('service-health-monitor-v1.1.0');
  const list = async () => JSON.parse(await cli(['plugins', 'list', '--json'])).bundles;
  const install = (file: string, code = 0) => cli(['plugins', 'import', file, '--approve', '--json'], '', code);
  await install(first);
  const broken: PortablePluginBundlePackage = JSON.parse(await readFile(next, 'utf8'));
  broken.manifest.version = '1.0.1';
  broken.manifest.tools!.push({ ...broken.manifest.tools![0], name: 'list_files' });
  const file = join(dir, 'conflict.json');
  await writeFile(file, JSON.stringify(broken));
  expect(JSON.parse(await install(file, 1)).error).toContain('Duplicate capability');
  expect(await list()).toMatchObject([{ id, version: '1.0.0', lifecycleState: 'mounted' }]);
  await install(next);
  expect(await list()).toMatchObject([{ id, version: '1.1.0', lifecycleState: 'mounted' }]);
  await cli(['plugins', 'rollback', id, '1.0.0', '--json']);
  expect(await list()).toMatchObject([{ id, version: '1.0.0', lifecycleState: 'mounted' }]);
  const elevated: PortablePluginBundlePackage = JSON.parse(await readFile(next, 'utf8'));
  elevated.manifest.version = '1.2.0';
  elevated.manifest.tools![0].tier = 'L3_RELEASE';
  const pending = join(dir, 'pending.json');
  await writeFile(pending, JSON.stringify(elevated));
  expect(JSON.parse(await cli(['plugins', 'import', pending, '--json'], '', 3)))
    .toMatchObject({ ok: false, status: 'pending_approval' });
  expect(await list()).toMatchObject([{ id, version: '1.0.0', lifecycleState: 'mounted' }]);
  await install(pending);
  expect(await list()).toMatchObject([{ id, version: '1.2.0', lifecycleState: 'mounted' }]);
  await cli(['plugins', 'uninstall', id, '--json']);
  expect(await list()).toEqual([]);
  expect(database(store => store.plugins.versions(id))).toEqual([]);
}, 90_000);

it('round trips a CLI profile and verifies the event journal after restart', async () => {
  const path = join(dir, 'profile.json');
  await cli(['profile-export', '--out', path]);
  const profile = JSON.parse(await readFile(path, 'utf8'));
  const note = { title: 'build', tags: ['ci'], content: 'Run the local build', enabled: true };
  await writeFile(path, JSON.stringify({ ...profile, notes: [note] }));
  expect(JSON.parse(await cli(['profile-import', '--in', path]))).toMatchObject({ ok: true, importedNotes: 1 });
  expect(JSON.parse(await cli(['profile-export'])).notes).toEqual([note]);
  expect(JSON.parse(await cli(['events', '--verify'])).chain.valid).toBe(true);
});

it('lists and ranks persisted cards, honoring scope and the requested result count', async () => {
  database(store => {
    for (let i = 0; i < 12; i++) store.memory.create({ scope: 'user', title: 'cobalt ' + i, content: 'paint' });
    store.memory.create({ scope: 'project', projectId: 'project', title: 'copper', content: 'metal' });
  });
  const listed = JSON.parse(await cli(['memory', 'list', '--scope', 'user', '--json']));
  expect(listed.memories).toHaveLength(12);
  const search = JSON.parse(await cli(['memory', 'search', 'paint', '--limit', '10', '--json']));
  expect(search.totalMatched).toBe(12);
  expect(search.items).toHaveLength(10);
  expect(search.items[0]).toMatchObject({ scope: 'user', content: 'paint' });
  expect(JSON.parse(await cli(['mcp', 'list', '--json']))).toEqual({ servers: [] });
});

it('executes and publishes the 10-case memory benchmark', async () => {
  const report = JSON.parse(await cli(['eval', '--suite', 'omemory-bench', '--json']));
  expect(report).toMatchObject({ suiteId: 'omemory-bench', totalCases: 10, passRate: 1, passedCases: 10 });
  expect(JSON.parse(await readFile(join(dir, 'eval', report.suiteId, report.runId, 'report.json'), 'utf8'))).toEqual(report);
});
