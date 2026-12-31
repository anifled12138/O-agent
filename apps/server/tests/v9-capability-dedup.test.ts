import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BootstrapEngine, findSimilarCapabilities } from '@harness/bootstrap';
import { HarnessServerApp } from '../src/app.js';
import { runSleepTimeDream, undoDreamDecision } from '../src/memory-dream.js';
import { computeWorkspaceHash } from '../src/plugins/project-identity.js';
import { loadWorkspaceProjectContext } from '../src/workspace-context.js';

let root: string;
let dataDir: string;
let workspaceDir: string;
let server: HarnessServerApp;

async function open() {
  server = new HarnessServerApp({ dataDir, runtimeId: 'local', runtimeName: 'dedup',
    runtimeKind: 'local', masterSecret: 'test-dedup' });
  await server.init();
}

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'v9-dedup-')));
  dataDir = join(root, 'data');
  workspaceDir = join(root, 'workspace');
  mkdirSync(join(workspaceDir, 'src'), { recursive: true });
  await open();
});

afterEach(async () => {
  await server.shutdown();
  rmSync(root, { recursive: true, force: true });
});

async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { workspaceDir, taskId: 'test', nodeId: 'local',
      runtimeId: 'local', toolCallId: name })).output;
  } finally { await lease.release(); }
}

it('scores normalized terms, tags and exact hosts, excluding inactive and host-only matches', () => {
  const tool = { name: 'lookup', description: 'invoices', tags: ['billing'], status: 'active',
    permissions: { netHttpsHosts: ['ledger.example'] } };
  const candidate = { name: 'search', description: 'Invoice', tags: ['billing'], allowedHosts: ['LEDGER.example.'] };
  expect(findSimilarCapabilities(candidate, [
    { ...tool, id: 'b' }, { ...tool, id: 'a' }, { ...tool, id: 'inactive', status: 'revoked' },
    { ...tool, id: 'elsewhere', permissions: { netHttpsHosts: ['other.example'] } },
    { ...tool, id: 'different', name: 'charts', description: 'metrics', tags: [] },
  ])).toEqual(['a', 'b'].map(capabilityId => ({ capabilityId, name: 'lookup', score: 3 / 5 })));
});

it('diagnoses before forging, permits a distinct implementation and keeps the original callable', async () => {
  const engine = new BootstrapEngine(server.kernel);
  const input = { id: 'ledger.first', name: 'export_invoices', description: 'Export invoices',
    sourceCode: 'input => ({value:"original"})', inputSchema: { type: 'object' as const },
    outputSchema: { type: 'object' as const }, sampleInputs: [{ input: {} }] };
  const first = await engine.forgeL1Fragment(input);
  expect(first.metadata.recommendation).toBe('create_new');
  const candidate = { name: 'exportInvoice', description: 'Export invoice' };
  const expected = { recommendation: 'upgrade_or_repair_existing',
    similarCapabilities: [{ capabilityId: input.id, name: input.name, score: 1 }] };
  expect(await invoke('diagnose_capabilities', { candidate })).toMatchObject(expected);
  expect(await invoke('diagnose_capabilities', { candidate: { name: 'orchid_taxonomy' } }))
    .toMatchObject({ recommendation: 'create_new', similarCapabilities: [] });
  const next = { ...input, ...candidate, id: 'ledger.second', sourceCode: 'input => ({value:"second"})' };
  expect((await engine.forgeL1Fragment(next)).metadata).toEqual(expected);
  await expect(engine.forgeL1Fragment({ ...next, id: input.id })).rejects.toThrow('Duplicate');
  expect(await invoke(input.name)).toEqual({ value: 'original' });
  expect(await invoke(candidate.name)).toEqual({ value: 'second' });
});

const dream = () => runSleepTimeDream({ store: server.store, workspaceDir, dataDir });
const undo = (id: string) => undoDreamDecision(server.store, workspaceDir, id);
const names = async () => (await loadWorkspaceProjectContext(workspaceDir)).skills.map(s => s.name);
const body = '1. list_files\n2. read_file src/orders.ts';
const source = () => join(workspaceDir, 'src/orders.ts');
function propose(id: string, title: string, content = body, trigger?: string) {
  server.store.memory.propose({ id, title, workspaceHash: computeWorkspaceHash(workspaceDir),
    kind: 'wiki_note', summary: 'inspect', confidence: 0.9,
    payload: { content, trigger, runIds: ['a', 'b'], toolSequence: ['list_files', 'read_file'] } });
}
async function seed(trigger?: string) {
  for (const id of ['a', 'b']) {
    const response = await server.app.request('/api/v2/sessions', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir }) });
    const { session } = await response.json() as { session: { id: string } };
    server.store.getRawDb().prepare(`INSERT INTO runs
      (id,session_id,status,budget_json,usage_json,owner_runtime_id,owner_pid,workspace_dir,user_prompt,created_at,updated_at)
      VALUES (?,?,'completed','{}','{}','local',?,?,'','','')`).run(id, session.id, process.pid, workspaceDir);
  }
  writeFileSync(source(), '');
  propose('initial', 'Inspect Orders', body, trigger);
  const [rel] = (await dream()).crystallizedSkills;
  expect(await names()).toEqual(['dream-inspect-orders']);
  return join(workspaceDir, rel);
}

it.each(['Inspect--ORDERS!', 'Review purchases'])('merges %s and undoes just the added steps', async title => {
  const file = await seed();
  const before = readFileSync(file, 'utf8');
  propose('revision', title, body + '\n3. grep_search orders');
  await dream();
  expect(readFileSync(file, 'utf8')).toBe(before + '3. grep_search orders\n');
  expect(readdirSync(join(workspaceDir, '.oagent/skills'))).toEqual(['dream-inspect-orders']);
  expect((await dream()).crystallizedSkills).toEqual([]);
  const [decision] = server.store.evolution.activity(computeWorkspaceHash(workspaceDir)).decisions;
  expect(decision).toMatchObject({ targetId: 'revision', reversible: true });
  await undo(String(decision.undoId));
  expect(readFileSync(file, 'utf8')).toBe(before);
});

it('uses the normalized trigger across renamed workflows and tracks newly merged root files', async () => {
  const file = await seed('Order Review');
  const manifest = join(workspaceDir, 'manifest.json');
  writeFileSync(manifest, '{}');
  propose('manifest', 'Inspect Manifest', '1. read_file manifest.json', 'order   review');
  await dream();
  expect(readFileSync(file, 'utf8')).toContain('3. read_file manifest.json');
  expect(await names()).toEqual(['dream-inspect-orders']);
  unlinkSync(manifest);
  expect((await dream()).withdrawnSkills).toHaveLength(1);
  expect(await names()).toEqual([]);
});

it('preserves manual edits through overlap, same slug and deletion of the source', async () => {
  const file = await seed();
  const manual = readFileSync(file, 'utf8') + 'Personal instructions\n';
  writeFileSync(file, manual);
  propose('alias', 'Review purchases', body + '\n3. grep_search orders');
  propose('same', 'Inspect Orders', '1. read_file notes');
  expect(await dream()).toMatchObject({ crystallizedSkills: [], withdrawnSkills: [] });
  unlinkSync(source());
  expect((await dream()).withdrawnSkills).toEqual([]);
  expect(readFileSync(file, 'utf8')).toBe(manual);
  expect(await names()).toEqual(['dream-inspect-orders']);
});

it('withdraws from discovery, survives restart, refuses collisions and honors restoration', async () => {
  const file = await seed();
  const before = readFileSync(file, 'utf8');
  unlinkSync(source());
  const { withdrawnSkills: [{ undoId }], prunedStaleMemories } = await dream();
  expect(prunedStaleMemories).toBe(1);
  expect(await names()).toEqual([]);
  await server.shutdown();
  await open();
  expect((await dream()).withdrawnSkills).toEqual([]);
  expect(server.store.evolution.activity(computeWorkspaceHash(workspaceDir)).decisions[0])
    .toMatchObject({ targetKind: 'skill', reversible: true, undoId });
  writeFileSync(file, 'custom');
  await expect(undo(undoId)).rejects.toThrow('Skill changed');
  expect(readFileSync(file, 'utf8')).toBe('custom');
  unlinkSync(file);
  await undo(undoId);
  expect(readFileSync(file, 'utf8')).toBe(before);
  await expect(undo(undoId)).rejects.toThrow('No reversible');
  await dream();
  expect(await names()).toEqual(['dream-inspect-orders']);
});

it.each(['merge', 'withdraw'])('rolls back %s after a later project memory failure', async action => {
  const file = await seed();
  const before = readFileSync(file, 'utf8');
  if (action === 'merge') propose('next', 'Review purchases', body + '\n3. grep_search orders');
  else unlinkSync(source());
  writeFileSync(join(workspaceDir, '.oagent/MEMORY.md'), '<!-- oa:auto-dream:start -->');
  await expect(dream()).rejects.toThrow('markers');
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(server.store.evolution.activity(computeWorkspaceHash(workspaceDir)).decisions).toHaveLength(1);
  if (action === 'merge') expect(server.store.memory.item('next')?.status).toBe('pending');
});
