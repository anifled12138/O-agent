import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, it, onTestFinished } from 'vitest';
import type { CounterfactualPair } from '@harness/eval';
import { HarnessStore } from '../src/store.js';
import { registerEvolutionRoutes } from '../src/routes/evolution.js';
import type { ServerRouteContext } from '../src/routes/context.js';

const pass = { passed: true, firstActionCorrect: true, uncachedTokens: 20, waitMs: 10, humanInterventions: 0 };
const fail = { ...pass, passed: false };
const transfer: CounterfactualPair = {
  taskId: 'transfer', kind: 'transfer', control: fail, treatment: pass,
  contextFingerprint: { model: 'demo', commit: 'abc', verifierId: 'test' },
};
const anti: CounterfactualPair = { ...transfer, taskId: 'anti', kind: 'anti_example', control: pass };
const gain = { pairs: [transfer, anti] };

function fixture(status: 'candidate' | 'active' | 'deprecated' = 'candidate') {
  const dir = mkdtempSync(join(tmpdir(), 'v13-gate-'));
  const path = join(dir, 'cards.db');
  let store = new HarnessStore(path);
  onTestFinished(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const app = new Hono();
  app.onError((error, c) => c.text(error.message, 500));
  registerEvolutionRoutes(app, { store } as ServerRouteContext);
  const now = new Date().toISOString();
  store.evolution.saveImmunityCard({
    id: 'card', workspaceHash: 'ws', toolName: 'read_file', errorPattern: 'missing',
    failureClass: 'not_found', avoidAction: 'wrong path', recommendedFix: 'check path',
    confidence: 0.4, hits: 0, falsePositives: 0, confirmations: 0, status, createdAt: now, updatedAt: now,
  });
  const post = (body: unknown, id = 'card') => app.request('/api/v2/immunity/' + id + '/counterfactual', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const read = () => store.evolution.getImmunityCard('card');
  function restartAndRead() {
    store.close();
    store = new HarnessStore(path);
    return read();
  }
  return { post, read, restartAndRead, store };
}

it('activates with refreshed confidence and expiry and persists across restart', async () => {
  const { post, restartAndRead } = fixture();
  const response = await post(gain);
  expect(response.status).toBe(200);
  const result = await response.json() as { card: { expiresAt: string } };
  expect(result).toMatchObject({ ok: true, report: { candidateId: 'card', decision: 'approve_inject' },
    card: { status: 'active', confidence: 0.8 } });
  expect(Date.parse(result.card.expiresAt)).toBeGreaterThan(Date.now());
  expect(restartAndRead()).toEqual(result.card);
});

it('keeps incomplete evidence out of injection', async () => {
  const { post, read } = fixture();
  expect(await (await post({ pairs: [transfer] })).json()).toMatchObject({
    report: { decision: 'keep_uninjected' }, card: { status: 'candidate' },
  });
  expect(read()?.status).toBe('candidate');
});

it('persists suspension on an anti-example regression', async () => {
  const { post, restartAndRead } = fixture('active');
  const response = await post({ pairs: [transfer, { ...anti, treatment: fail }] });
  expect(response.status).toBe(200);
  const result = await response.json() as { card: unknown };
  expect(result).toMatchObject({ report: { decision: 'suspend_misapplied' }, card: { status: 'deprecated' } });
  expect(restartAndRead()).toEqual(result.card);
});

it('does not automatically restore deprecated cards', async () => {
  const { post, read } = fixture('deprecated');
  expect((await post(gain)).status).toBe(200);
  expect(read()?.status).toBe('deprecated');
});

it('rejects malformed or sensitive evidence without reflecting it or changing the card', async () => {
  const { post, read } = fixture();
  const before = read();
  const secret = 'sk-private-fixture';
  for (const body of ['{', null, [], { pairs: {} }, { pairs: [null] },
    { pairs: [{ ...transfer, taskId: secret }, anti] },
    { pairs: [{ ...transfer, contextFingerprint: { ...transfer.contextFingerprint, model: secret } }] }]) {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(secret);
    expect(read()).toEqual(before);
  }
  expect((await post(gain, 'unknown')).status).toBe(404);
});

it('honors pending inbox approval', async () => {
  const { post, read, store } = fixture();
  store.memory.propose({ id: 'card', workspaceHash: 'ws', kind: 'immunity_card', title: 'review',
    summary: 'review', payload: { cardId: 'card' }, confidence: 1 });
  expect((await post(gain)).status).toBe(409);
  expect(read()?.status).toBe('candidate');
});

it('rolls back a mismatched readback', async () => {
  const { post, read, store } = fixture();
  const before = read();
  store.getRawDb().exec(`CREATE TRIGGER corrupt_timestamp AFTER UPDATE ON immunity_cards
    WHEN NEW.updated_at <> 'invalid' BEGIN UPDATE immunity_cards SET updated_at = 'invalid' WHERE id = NEW.id; END`);
  const response = await post(gain);
  expect(response.status).toBe(500);
  expect(await response.text()).toContain('回读不一致');
  expect(read()).toEqual(before);
});
