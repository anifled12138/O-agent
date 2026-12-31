import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { defaultContextCompactor } from '@harness/runtime';
import { HarnessStore, type ChatSession } from '../src/store.js';
import { estimateSessionContextTokens, saveVerifiedSummary } from '../src/compaction.js';

it('seeks the latest visible checkpoint, preserves audit history and honors newer cursors after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkpoint-'));
  const db = join(dir, 'history.db');
  let store = new HarnessStore(db);
  try {
    const createdAt = new Date().toISOString();
    const session: ChatSession = {
      id: 's', title: 'history', workspaceDir: dir, providerId: null, model: null, executionNodeId: 'local',
      permissionProfile: 'full_auto', status: 'idle', planSteps: [], createdAt, updatedAt: createdAt,
    };
    store.saveSession(session);
    const sessionId = session.id;
    const append = (id: string, content: string, role: 'user' | 'guidance' | 'assistant', branchId?: string) =>
      store.runtime.appendTurn({ id, runId: 'run', sessionId, stepIndex: 0, role, content, createdAt, branchId });
    const user = (id: string, content: string) => {
      store.saveMessage({ id, sessionId, role: 'user', content, createdAt, toolCalls: [] });
      append(id, content, 'user');
    };
    const checkpoint = (id: string, content: string, branch?: string) =>
      append('context_checkpoint_' + id, JSON.stringify([{ role: 'user', content }]), 'guidance', branch);
    store.withSessionWrite(() => {
      user('old', 'covered'.repeat(10000));
      for (let i = 0; i < 800; i++) {
        if (i % 100 === 0) checkpoint(String(i), 'history'.repeat(40000));
        append('a' + i, 'audit'.repeat(1000), 'assistant');
      }
      checkpoint('latest', 'compact', 'main');
      checkpoint('side', 'branch only', 'side');
      checkpoint('hidden', 'hidden', 'discard');
      store.runtime.markBranchTurnsSuperseded(sessionId, 'discard', 'undo');
      user('new', 'recent');
    });
    const plan = store.getRawDb().prepare(`EXPLAIN QUERY PLAN SELECT rowid FROM turns
      WHERE session_id=? AND role='guidance' AND superseded_by IS NULL AND id GLOB 'context_checkpoint_*'
        AND rowid>=? AND (branch_id IS NULL OR branch_id=?) ORDER BY rowid DESC LIMIT 1`).all(sessionId, 1, 'main');
    expect(JSON.stringify(plan)).toContain('idx_turns_visible_checkpoint');
    expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
    const window = store.runtime.readContextWindow(sessionId);
    expect(window.turns.map(t => t.id)).toEqual(['context_checkpoint_latest', 'new']);
    expect(window.coveredUpToRowid).toBe(window.checkpointRowid);
    expect(store.runtime.readContextWindow(sessionId, { branchId: 'side' }).turns.map(t => t.id))
      .toEqual(['context_checkpoint_side', 'new']);
    const estimate = vi.fn(defaultContextCompactor.estimate);
    const messages = store.listMessages(sessionId);
    const incoming = { ...messages[0], id: 'pending', content: 'incoming' };
    estimateSessionContextTokens(session, [...messages, incoming], { ...defaultContextCompactor, estimate }, store);
    expect(estimate.mock.calls[0][0].slice(1).map(m => m.content)).toEqual(['compact', 'recent', 'incoming']);
    store.getRawDb().prepare("UPDATE turns SET superseded_by=NULL WHERE id='context_checkpoint_hidden'").run();
    const save = vi.spyOn(store, 'saveCompaction').mockImplementationOnce((id, summary, cutoff) => {
      HarnessStore.prototype.saveCompaction.call(store, id, summary, cutoff);
      throw new Error('rollback');
    });
    expect(() => saveVerifiedSummary(store, session, 'new summary', messages[0])).toThrow('rollback');
    expect(store.getSession(sessionId)?.compactedSummary).toBeFalsy();
    save.mockRestore();
    saveVerifiedSummary(store, session, 'new summary', messages[0]);
    store.close();
    store = new HarnessStore(db);
    const saved = store.getSession(sessionId)!;
    expect(saved.compactedSummary).toBe('new summary');
    expect(estimateSessionContextTokens(saved, store.listMessages(sessionId), undefined, store).turns.map(t => t.id))
      .toEqual(['new']);
    expect(store.runtime.getTurnById(sessionId, 'a0')?.content).toBe('audit'.repeat(1000));
    expect(store.runtime.getTurnById('other', 'a0')).toBeUndefined();
    expect(store.runtime.listTurnsByRun('run')).toHaveLength(813);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
