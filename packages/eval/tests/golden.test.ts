import { mkdtemp, readFile, rm, mkdir, readdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessServerApp } from '../../../apps/server/src/app.js';
import { goldenSuite, listReports, omemoryBenchSuite, v3RegressionSuite, saveReport, summarize, type Trial } from '../src/index.js';
import { liveClient, session } from '../../../benchmarks/runtime.js';

let dir: string;
const row: Trial = {
  caseId: 'invoice',
  title: 'Invoice',
  category: 'backend',
  passed: true,
  durationMs: 30,
  promptTokens: 100,
  cachedPromptTokens: 60,
  completionTokens: 20,
  totalTokens: 120,
};
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'golden-test-'));
  vi.stubEnv('HARNESS_EVAL_DIR', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('golden suite', () => {
  it('compares matching tasks, weights cache by prompt tokens and counts each token once', async () => {
    const other = { ...row, caseId: 'paging', cachedPromptTokens: 0, promptTokens: 200, totalTokens: 220 };
    const baseline = summarize('live_model', 'a', [row, other]);
    const report = summarize('live_model', 'b', [other, { ...row, passed: false }], baseline);
    expect(report.comparison?.regressions).toEqual(['invoice']);
    expect(report.comparison?.passRateDelta).toBe(-0.5);
    expect(report.cacheHitRate).toBe(0.2);
    expect(report).toMatchObject({ promptTokens: 300, cachedPromptTokens: 60, completionTokens: 40,
      totalTokens: 340, avgDurationMs: 30, passRate: 0.5 });
    const trial = { ...row, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 };
    const adapter = liveClient('ollama', 'fixture');
    await session(dir, trial, {
      config: adapter.config,
      async complete() {
        return {
          model: 'fixture',
          content: 'Finished',
          toolCalls: [],
          finishReason: 'stop',
          latencyMs: 1,
          usage: { promptTokens: 100, cachedPromptTokens: 60, completionTokens: 20, totalTokens: 120 },
        };
      },
    })({ goal: 'Check', writable: [], replay: [], verify: async () => {} });
    expect(trial).toEqual(row);
    expect(() => summarize('mock', 'a', [row], baseline)).toThrow(/Baseline/);
  });

  it('keeps the published pair intact when another publish fails', async () => {
    const report = summarize('mock', 'test', [row]);
    const dest = await saveReport(dir, report);
    await expect(saveReport(dir, { ...report, modelId: 'changed' })).rejects.toThrow();
    expect(await listReports(dir)).toEqual([report]);
    expect(await readdir(dir)).toEqual([report.runId]);
    const markdown = await readFile(path.join(dest, 'report.md'), 'utf8');
    expect(markdown).toContain('1/1');
    expect(markdown).toContain('Prompt cache 60.00%');
    expect(markdown).toContain('| Invoice | PASS | 30 | 100 | 60 | 20 | 120 |');
    expect(markdown).not.toContain('USD');
  });

  it('reads historical reports with current token totals without rewriting the original', async () => {
    const baseline = summarize('live_model', 'a', [row]);
    const report = summarize('live_model', 'b', [row], baseline);
    const folder = path.join(dir, report.runId);
    await mkdir(folder);
    const file = path.join(folder, 'report.json');
    const original = JSON.stringify({
      ...report, promptTokens: undefined, cachedPromptTokens: undefined, completionTokens: undefined,
      estimatedCost: 1, cases: [{ ...row, estimatedCost: 1 }], comparison: { ...report.comparison, costDelta: 1 },
    });
    await writeFile(file, original);
    expect(await listReports(dir)).toEqual([report]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('serves authenticated reports after server restart and verifies a live WAL backup', async () => {
    const start = async () => {
      const app = new HarnessServerApp({
        dataDir: dir,
        runtimeKind: 'cloud',
        runtimeId: 'test',
        runtimeName: 'test',
        authToken: 'test-token',
        masterSecret: 'test-secret',
      });
      await app.init();
      return app;
    };
    const root = path.join(dir, 'eval');
    const report = summarize('mock', 'test', [row]);
    const options = { headers: { Authorization: 'Bearer test-token' } };
    let server = await start();
    try {
      expect((await server.app.request('/api/v2/eval/runs')).status).toBe(401);
      await mkdir(root);
      await saveReport(root, report);
      const res = await server.app.request('/api/v2/eval/suites', options);
      expect(await res.json()).toEqual({ suites: [{ ...goldenSuite, lastRun: report }, omemoryBenchSuite, v3RegressionSuite] });
      const backupDir = path.join(dir, 'backups');
      const writer = new DatabaseSync(path.join(dir, 'harness.db'));
      try {
        writer.exec('CREATE TABLE marker(id INTEGER); INSERT INTO marker VALUES(42)');
        execFileSync(process.execPath, ['deploy/backup.mjs'], {
          env: { ...process.env, HARNESS_DATA_DIR: dir, HARNESS_BACKUP_DIR: backupDir },
        });
        const copy = new DatabaseSync(path.join(backupDir, (await readdir(backupDir))[0]), { readOnly: true });
        try {
          expect(copy.prepare('SELECT id FROM marker').get()?.id).toBe(42);
        } finally {
          copy.close();
        }
      } finally {
        writer.close();
      }
    } finally {
      await server.shutdown();
    }
    server = await start();
    try {
      const query = (suffix: string) => server.app.request('/api/v2/eval/' + suffix, options);
      expect(await (await query('runs')).json()).toEqual({ runs: [report] });
      expect(await (await query('runs/' + report.runId)).json()).toEqual(report);
      expect((await query('runs/invalid')).status).toBe(404);
      expect(await (await query('health')).json()).toMatchObject({
        authEnabled: true,
        eventChainValid: true,
        runtimeKind: 'cloud',
      });
    } finally {
      await server.shutdown();
    }
  });

  it.each(['deepseek', 'openai', 'anthropic', 'gemini', 'ollama'])(
    'uses the provider adapter for %s',
    async (name) => {
      vi.stubEnv(name.toUpperCase() + '_API_KEY', 'fixture');
      vi.stubEnv(name.toUpperCase() + '_BASE_URL', '');
      const request = vi.fn(async (_url: string) =>
        Response.json(
          name === 'anthropic'
            ? {
                content: [{ type: 'text', text: 'test' }],
                usage: { input_tokens: 8, cache_read_input_tokens: 2, output_tokens: 3 },
              }
            : name === 'ollama'
              ? {
                  message: { role: 'assistant', content: 'test' },
                  done: true,
                  done_reason: 'stop',
                  prompt_eval_count: 10,
                  eval_count: 3,
                }
              : {
                  choices: [{ message: { role: 'assistant', content: 'test' }, finish_reason: 'stop' }],
                  usage: {
                    prompt_tokens: 10,
                    prompt_tokens_details: { cached_tokens: 2 },
                    completion_tokens: 3,
                    total_tokens: 13,
                  },
                },
        ),
      );
      vi.stubGlobal('fetch', request);
      const client = liveClient(name, 'test');
      const response = await client.complete({ messages: [{ role: 'user', content: 'hello' }] });
      expect(request.mock.calls[0][0]).toMatch(
        name === 'anthropic' ? /v1\/messages$/ : name === 'ollama' ? /\/api\/chat$/ : /chat\/completions$/,
      );
      expect(response.usage).toMatchObject({
        totalTokens: 13,
        cachedPromptTokens: name === 'ollama' ? 0 : 2,
      });
    },
  );
});
