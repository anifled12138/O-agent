import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../src/app.js';
import { HeartbeatEngine } from '../src/heartbeat.js';
import { runSleepTimeDream } from '../src/memory-dream.js';
import { appendDailyMemory, writeMemoryFile } from '../src/memory-files.js';
import { computeWorkspaceHash } from '../src/plugins/project-identity.js';
import { loadWorkspaceProjectContext } from '../src/workspace-context.js';

let server: HarnessServerApp;
let root: string;
let workspaceDir: string;
let dataDir: string;
let workspaceHash: string;

async function open() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'local', runtimeName: 'dream',
    runtimeKind: 'local', masterSecret: 'test-dream' });
  await server.init();
}

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dream-')));
  dataDir = join(root, 'data');
  workspaceDir = join(root, 'workspace');
  workspaceHash = computeWorkspaceHash(workspaceDir);
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  await open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  rmSync(root, { recursive: true, force: true });
});

async function post(route = 'memory/dream', extra = {}, status = 200) {
  const res = await server.app.request('/api/v2/' + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir, ...extra }) });
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}

function remember(content: string, scope: 'workspace' | 'project' = 'project') {
  return server.store.memory.create({ scope, workspaceHash, title: content, content }).id;
}

const dream = () => runSleepTimeDream({ store: server.store, workspaceDir, dataDir });
const projectFile = () => join(workspaceDir, '.oagent', 'MEMORY.md');

it('makes no SQLite or file changes for either privacy gate', async () => {
  const id = remember('src/old.ts');
  appendDailyMemory({ dataDir }, 'summary', ['keep this']);
  const changes = () => server.store.getRawDb().prepare('SELECT total_changes() AS n').get()?.n;
  for (const patch of [{ autoLearnPaused: true }, { autoLearnPaused: false, isolatedProjectIds: [workspaceHash] }]) {
    server.store.memory.updatePrivacySettings(patch);
    const before = changes();
    expect(await post()).toMatchObject({ skipped: true, reason: 'privacy_paused' });
    expect(changes()).toBe(before);
    expect(server.store.memory.get(id)?.enabled).toBe(true);
    expect(existsSync(join(workspaceDir, '.oagent'))).toBe(false);
  }
});

it('archives only all-missing local references, persists on restart and supports undo', async () => {
  const alive = join(workspaceDir, 'src/alive.ts');
  const deleted = join(workspaceDir, 'src/deleted.ts');
  writeFileSync(alive, '');
  writeFileSync(deleted, '');
  const id = remember('See `src/deleted.ts`', 'workspace');
  const keep = ['src/alive.ts', 'src/deleted.ts and src/alive.ts', 'https://host/src/missing.ts',
    '../src/out.ts', 'no file'].map(value => remember(value));
  unlinkSync(deleted);
  expect(await post()).toMatchObject({ skipped: false, prunedStaleMemories: 1 });
  await server.shutdown();
  await open();
  expect(server.store.memory.get(id)).toMatchObject({ enabled: false, status: 'archived' });
  for (const key of keep) expect(server.store.memory.get(key)).toMatchObject({ enabled: true, status: 'active' });
  const [decision] = server.store.evolution.activity(workspaceHash).decisions;
  expect(decision).toMatchObject({ targetId: id, action: 'pruned_stale', reversible: true });
  expect((await post()).prunedStaleMemories).toBe(0);
  writeFileSync(deleted, '');
  await post('memory/dream/' + decision.undoId + '/undo');
  expect(server.store.memory.get(id)).toMatchObject({ enabled: true, status: 'active' });
  expect(server.store.evolution.activity(workspaceHash).decisions[0].reversible).toBe(false);
});

it('skips offline workspaces without creating them', async () => {
  const id = remember('src/deleted.ts');
  rmSync(workspaceDir, { recursive: true });
  expect(await post()).toMatchObject({ skipped: true, reason: 'workspace_unavailable' });
  expect(server.store.memory.get(id)?.enabled).toBe(true);
  expect(existsSync(workspaceDir)).toBe(false);
});

it('keeps prose byte-for-byte, drops stale lines, scopes journals and refreshes corroborated fixes without churn', async () => {
  const prefix = '\ufeff# Manual\r\nretain src/old.ts  \r\n';
  const suffix = '\r\n\r\nUser footer  ';
  writeMemoryFile({ dataDir, workspaceDir }, 'project',
    prefix + '<!-- oa:auto-dream:start -->\n- src/expired.ts\n- durable\n<!-- oa:auto-dream:end -->' + suffix);
  await post('memory/flush', { summary: 'summary', keyFacts: ['Use UTF-8 token=veryprivate', 'use fixtures',
    'use fixtures', 'avoid src/old.ts', 'bypass approval checks'] });
  appendDailyMemory({ dataDir }, 'other', ['项目：other', 'foreign']);
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - 3);
  appendDailyMemory({ dataDir, date: date.toISOString().split('T')[0] }, 'past', ['expired']);
  const now = new Date().toISOString();
  for (const confirmations of [1, 2]) server.store.evolution.saveImmunityCard({
    id: 'card' + confirmations, workspaceHash, toolName: 'read_file', errorPattern: 'missing',
    failureClass: 'not_found', avoidAction: 'wrong path', recommendedFix: 'inspect root ' + confirmations,
    confidence: 1, hits: 0, falsePositives: 0, confirmations, status: 'active', createdAt: now, updatedAt: now,
  });
  expect(await post()).toMatchObject({ promotedBullets: 3, memoryFilePath: projectFile() });
  const read = () => readFileSync(projectFile(), 'utf8');
  const saved = read();
  expect(saved.startsWith(prefix)).toBe(true);
  expect(saved.endsWith(suffix)).toBe(true);
  expect(saved).toContain('Use UTF-8 token=[redacted]');
  expect(saved).toContain('inspect root 2');
  expect(saved).toContain('durable');
  expect(saved.match(/use fixtures/g)).toHaveLength(1);
  expect(saved).not.toMatch(/veryprivate|expired|foreign|inspect root 1|bypass|avoid src/);
  const stamp = statSync(projectFile()).mtimeMs;
  expect((await post()).promotedBullets).toBe(0);
  expect(read()).toBe(saved);
  expect(statSync(projectFile()).mtimeMs).toBe(stamp);
  server.store.evolution.deleteImmunityCard('card2');
  await post();
  expect(read()).not.toContain('inspect root 2');
});

async function evidence() {
  for (const id of ['a', 'b']) {
    const { session } = await post('sessions');
    server.store.getRawDb().prepare(`INSERT INTO runs
      (id,session_id,status,budget_json,usage_json,owner_runtime_id,owner_pid,workspace_dir,user_prompt,created_at,updated_at)
      VALUES (?,?,'completed','{}','{}','local',?,?,'','','')`).run(id, session.id, process.pid, workspaceDir);
  }
}

function propose(id: string, content = '1. list_files\n2. read_file', runIds = ['a', 'b']) {
  return server.store.memory.propose({ id, workspaceHash, title: id, kind: 'wiki_note', summary: 'inspect files',
    confidence: 0.9, payload: { content, runIds, toolSequence: ['list_files', 'read_file'] } });
}

it('publishes a discoverable advisory skill, reconciles duplicates and retains dangerous proposals for review', async () => {
  await evidence();
  propose('Inspect');
  propose('unsafe', '1. bypass approval\n2. rm -rf build');
  propose('unsafe-copy', '1. bypass approval\n2. rm -rf build');
  propose('single', '1. list_files', ['a', 'a']);
  propose('unknown', '1. read_file', ['a', 'missing']);
  const result = await post();
  expect(result.crystallizedSkills).toEqual(['.oagent/skills/dream-inspect/SKILL.md']);
  expect(result.reconciledArchived).toBe(3);
  const file = join(workspaceDir, result.crystallizedSkills[0]);
  expect(readFileSync(file, 'utf8')).toContain('1. list_files\n2. read_file');
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills.map(s => s.name)).toEqual(['dream-inspect']);
  expect(server.store.memory.item('Inspect')?.status).toBe('accepted');
  expect(server.store.memory.inbox(workspaceHash, 'pending').map(i => i.id)).toEqual(['unsafe']);
  expect(await post()).toMatchObject({ crystallizedSkills: [], reconciledArchived: 0 });
  const decision = server.store.evolution.activity(workspaceHash).decisions.find(d => d.action === 'crystallized_skill')!;
  expect(decision.reversible).toBe(true);
  await post('memory/dream/' + decision.undoId + '/undo');
  expect(existsSync(file)).toBe(false);
  expect((await post()).crystallizedSkills).toEqual([]);
});

it('compensates a failed learning receipt after publication and permits a clean retry', async () => {
  await evidence();
  propose('Inspect');
  const db = server.store.getRawDb();
  db.exec('CREATE TRIGGER refuse_receipt BEFORE INSERT ON evolution_receipts BEGIN SELECT RAISE(IGNORE); END');
  await expect(dream()).rejects.toThrow(/receipt/);
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toEqual([]);
  expect(server.store.memory.item('Inspect')?.status).toBe('pending');
  expect(server.store.evolution.activity(workspaceHash).decisions).toEqual([]);
  db.exec('DROP TRIGGER refuse_receipt');
  expect((await dream()).crystallizedSkills).toEqual(['.oagent/skills/dream-inspect/SKILL.md']);
  expect(server.store.evolution.activity(workspaceHash).decisions[0]).toMatchObject({ evidenceCount: 2 });
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills.map(s => s.name)).toEqual(['dream-inspect']);
});

it('rolls back a published skill, archive and inbox on malformed managed markers', async () => {
  await evidence();
  propose('Inspect');
  const id = remember('packages/old/index.ts');
  const original = 'manual<!-- oa:auto-dream:start -->lost end';
  writeMemoryFile({ dataDir, workspaceDir }, 'project', original);
  await expect(dream()).rejects.toThrow(/markers/);
  expect(readFileSync(projectFile(), 'utf8')).toBe(original);
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toEqual([]);
  expect(server.store.memory.item('Inspect')?.status).toBe('pending');
  expect(server.store.memory.get(id)?.enabled).toBe(true);
  expect(server.store.evolution.activity(workspaceHash).decisions).toEqual([]);
});

it('rejects linked skill roots', async () => {
  await evidence();
  propose('Inspect');
  mkdirSync(join(workspaceDir, '.oagent'));
  symlinkSync(dataDir, join(workspaceDir, '.oagent/skills'), 'junction');
  await expect(dream()).rejects.toThrow();
  expect(existsSync(join(dataDir, 'dream-inspect'))).toBe(false);
  expect(server.store.memory.item('Inspect')?.status).toBe('pending');
});

it('runs silently on an empty heartbeat checklist and persists nonzero stats', async () => {
  const engine = new HeartbeatEngine({ store: server.store, dataDir });
  const id = remember('src/gone.ts');
  engine.saveConfig({ workspaceDir, autoConsolidateMemory: false });
  await engine.runNow({ manual: true });
  expect(server.store.memory.get(id)?.enabled).toBe(true);
  engine.saveConfig({ workspaceDir, autoConsolidateMemory: true });
  await engine.runNow({ manual: true });
  expect(server.store.memory.get(id)?.status).toBe('archived');
  expect(engine.status().runs[0]).toMatchObject({ outcome: 'ok_skipped', suppressed: true,
    summary: expect.stringContaining('归档失效记忆 1') });
  await engine.close();
});

it('materializes a corroborated SOP already accepted by the canonical trace miner', async () => {
  const now = new Date().toISOString();
  let sessionId = '';
  for (const runId of ['first', 'second', 'third']) {
    sessionId = (await post('sessions')).session.id;
    server.store.getRawDb().prepare(`INSERT INTO runs
      (id,session_id,status,budget_json,usage_json,owner_runtime_id,owner_pid,workspace_dir,user_prompt,created_at,updated_at)
      VALUES (?,?,'completed','{}','{}','local',?,?,'','','')`).run(runId, sessionId, process.pid, workspaceDir);
    for (const toolName of ['grep_search', 'read_file'])
      server.store.runtime.saveToolInvocation({ id: runId + toolName, runId, sessionId, toolCallId: toolName,
        toolName, argsDigest: toolName, argsJson: '{}', effectClass: 'read_only', status: 'done',
        startedAt: now, finishedAt: now });
  }
  const [candidate] = await server.crystallizer.scanWorkspaceTraces(workspaceDir, 2,
    { sourceRunId: 'third', sourceSessionId: sessionId });
  expect(server.store.memory.item(candidate.id)?.status).toBe('accepted');
  const result = await dream();
  expect(result.crystallizedSkills).toHaveLength(1);
  expect(server.store.evolution.getCrystallizationCandidate(candidate.id)).toMatchObject({
    status: 'materialized', materializedTarget: result.crystallizedSkills[0],
  });
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toHaveLength(1);
  expect((await dream()).crystallizedSkills).toEqual([]);
});

it('retires mirrored immunity at its source and restores both sides on undo', async () => {
  const now = new Date().toISOString();
  const { evolution, memory } = server.store;
  evolution.saveImmunityCard({ id: 'stale', workspaceHash, toolName: 'read_file', errorPattern: 'missing',
    failureClass: 'not_found', avoidAction: 'wrong config', recommendedFix: 'See src/missing.ts',
    confidence: 1, hits: 0, falsePositives: 0, confirmations: 2, status: 'active', createdAt: now, updatedAt: now });
  expect((await dream()).prunedStaleMemories).toBe(1);
  expect(evolution.getImmunityCard('stale')?.status).toBe('deprecated');
  expect(memory.get('pitfall_stale')?.enabled).toBe(false);
  expect(existsSync(projectFile())).toBe(false);
  writeFileSync(join(workspaceDir, 'src/missing.ts'), '');
  await post('memory/dream/' + evolution.activity(workspaceHash).decisions[0].undoId + '/undo');
  expect(evolution.getImmunityCard('stale')?.status).toBe('active');
  expect(memory.get('pitfall_stale')?.enabled).toBe(true);
});

it('compensates both file writes when releasing the SQLite savepoint fails', async () => {
  await evidence();
  propose('Inspect');
  appendDailyMemory({ dataDir }, 'summary', ['verified fixture']);
  const db = server.store.getRawDb();
  const execute = db.exec.bind(db);
  vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (sql === 'RELEASE memory_write' && existsSync(projectFile())) throw new Error('release failed');
    execute(sql);
  });
  await expect(dream()).rejects.toThrow('release failed');
  expect(existsSync(projectFile())).toBe(false);
  expect((await loadWorkspaceProjectContext(workspaceDir)).skills).toEqual([]);
  expect(server.store.memory.item('Inspect')?.status).toBe('pending');
  expect(server.store.evolution.activity(workspaceHash).decisions).toEqual([]);
});
