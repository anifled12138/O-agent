import { afterEach, beforeEach, expect, it } from 'vitest';
import { commitEvolution, type EvolutionChange } from '@harness/wiki';
import { HarnessStore } from '../src/store.js';

let store: HarnessStore;
beforeEach(() => { store = new HarnessStore(':memory:'); });
afterEach(() => store.close());

function proposal() {
  const { memory } = store;
  return {
    kind: 'preference' as const, projectId: 'project', workspace: 'workspace', subject: 'comparison',
    expectedRevision: 'initial', revision: () => 'initial', reason: 'verified example',
    evidenceIds: ['turn-b', 'turn-a', 'turn-a'],
    proposal: { kind: 'reviewed_feedback', content: '比较时给出对照表' },
    apply() {
      const saved = memory.learnInteraction('comparison', '比较时给出对照表', 'session', 'run',
        { model: 'fixture', messageIds: ['turn-b','turn-a'], quoteDigests: ['a','b'] });
      return { targetId: saved.id, version: String(saved.version) };
    },
    readVersion(id: string) { return memory.get(id)?.version.toString(); },
  };
}

it('deduplicates reordered evidence even after withdrawal and keeps user overrides', () => {
  const { evolution, memory } = store;
  const change = proposal();
  expect(evolution.adopt(change)).toBe('applied');
  const decision = evolution.activity().decisions[0];
  expect(decision).toMatchObject({ evidenceCount: 2, targetKind: 'preference' });
  const card = memory.interactionTopic('comparison')[0];
  memory.edit(card, { content: '用户自己写的内容' });
  expect(() => evolution.undoDecision(String(decision.undoId))).toThrow(/changed/);
  expect(memory.get(card.id)).toMatchObject({ source: 'manual', enabled: true, content: '用户自己写的内容' });
  expect(evolution.adopt({ ...change, evidenceIds: ['turn-a','turn-b'] })).toBe('duplicate');
  expect(evolution.activity().decisions).toHaveLength(1);
});

it('withdraws the exact learned version once and never relearns the same pair', () => {
  const { evolution, memory } = store;
  evolution.adopt(proposal());
  const id = String(evolution.activity().decisions[0].undoId);
  evolution.undoDecision(id);
  expect(memory.interactionTopic('comparison')).toHaveLength(0);
  expect(evolution.adopt(proposal())).toBe('duplicate');
  expect(() => evolution.undoDecision(id)).toThrow();
});

it('rolls back both memory and decision on failed readback or missing receipt', () => {
  const { evolution, memory } = store;
  expect(() => evolution.adopt({ ...proposal(), readVersion: () => undefined })).toThrow(/readback/);
  expect(memory.interactionTopic('comparison')).toHaveLength(0);
  memory.db.exec('CREATE TRIGGER refuse BEFORE INSERT ON evolution_receipts BEGIN SELECT RAISE(IGNORE); END');
  expect(() => evolution.adopt(proposal())).toThrow(/receipt/);
  expect(memory.interactionTopic('comparison')).toHaveLength(0);
  expect(evolution.activity().decisions).toHaveLength(0);
  memory.db.exec('DROP TRIGGER refuse');
  expect(evolution.adopt(proposal())).toBe('applied');
});

it('checks live privacy, revision and policy before any write', () => {
  const { evolution, memory } = store;
  const change = proposal();
  memory.updatePrivacySettings({ isolatedProjectIds: ['project'] });
  expect(evolution.adopt(change)).toBe('paused');
  memory.updatePrivacySettings({ isolatedProjectIds: [], autoLearnPaused: true });
  expect(evolution.adopt(change)).toBe('paused');
  memory.updatePrivacySettings({ autoLearnPaused: false });
  expect(evolution.adopt({ ...change, revision: () => 'edited' })).toBe('stale');
  expect(evolution.adopt({ ...change, evidenceIds: [' '] })).toBe('insufficient_evidence');
  expect(evolution.adopt({ ...change, evidenceIds: ['turn-a', 'turn-a'] })).toBe('insufficient_evidence');
  expect(evolution.adopt({ ...change, proposal: { ...change.proposal, executable: true } })).toBe('approval_required');
  expect(memory.interactionTopic('comparison')).toHaveLength(0);
  expect(evolution.activity().decisions).toHaveLength(1);
  expect(evolution.activity().decisions[0]?.action).toBe('approval_required');
});

it('runs an unfamiliar advisory target with no domain dispatch in the engine', () => {
  const db = store.memory.db;
  db.exec('CREATE TEMP TABLE recommendations (id TEXT PRIMARY KEY, revision TEXT)');
  const change: EvolutionChange = {
    ...proposal(), kind: 'wallpaper-compatibility-hint', subject: 'renderer',
    apply() {
      db.prepare('INSERT INTO recommendations VALUES(?,?)').run('hint', 'v2');
      return { targetId: 'hint', version: 'v2' };
    },
    readVersion: id => String(db.prepare('SELECT revision FROM recommendations WHERE id=?').get(id)?.revision),
  };
  const seen = new Set<string>();
  expect(commitEvolution({
    transaction: fn => store.memory.transaction(fn), privacy: () => store.memory.getPrivacySettings(),
    recorded: key => seen.has(key), record: key => { seen.add(key); },
  }, change)).toBe('applied');
  expect(change.readVersion('hint')).toBe('v2');
});
