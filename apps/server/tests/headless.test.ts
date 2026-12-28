import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { MockModelClient } from '@harness/provider';
import { runHeadless } from '../src/eval/headless.js';
import { closureBenchmark } from '../src/eval/closure-benchmark.js';

it('runs isolated pairs, records actual injection and checks files independently of model termination', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-test-'));
  try {
    const { dir, report } = await runHeadless(root);
    const rows = (await fs.readFile(path.join(dir, 'trials.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(report.trials.map(t => t.arm)).toEqual(['baseline','candidate','candidate','baseline']);
    expect(report.summary?.recommendation).toBe('insufficient_evidence');
    expect(rows.map(r => r.requests[0].knowledge.length)).toEqual([0, 1, 1, 0]);
    expect(new Set(rows.map(r => r.config)).size).toBe(1);
    expect(rows.map(r => r.actual)).toEqual(['[0,3,8]', '[0,3,8]', '4', '4']);
    for (const r of rows) {
      expect(r.metrics.succeeded).toBe(true);
      expect(r.calls[0].evidence.capability.id).toBe('core.read_file');
      expect(r.calls[0].evidence.knowledge).toEqual(r.requests[0].knowledge);
      expect(r.calls[1].evidence.knowledge).toEqual(r.requests[1].knowledge);
      expect(r.calls).toMatchObject([{ tool: 'read_file', status: 'done' }, { tool: 'write_file', status: 'done' }]);
    }
    const silent = (name: string) => new MockModelClient(() => ({
      content: 'Done', finishReason: 'stop', model: name, latencyMs: 0, toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
    }), name);
    const missing = await runHeadless(root, () => silent('fixed'));
    expect(missing.report.trials.every(t => !t.succeeded)).toBe(true);
    let counter = 0;
    await expect(runHeadless(root, () => silent(String(counter++)))).rejects.toThrow('configuration drift');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('propagates artifact, version, knowledge and ambiguous file dependencies conservatively', () => {
  const rows = closureBenchmark();
  expect(rows.map(r => r.recall)).toEqual([1,1,1,1,1]);
  expect(rows.map(r => r.precision)).toEqual([1,0.5,1,1,1]);
  expect(rows.map(r => r.needsReconciliation)).toEqual([['send'],[],['send'],['send'],['send']]);
});
