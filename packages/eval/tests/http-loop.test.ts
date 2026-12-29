import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { exercise } from '../../../benchmarks/cases.js';
import { liveClient } from '../../../benchmarks/runtime.js';
import { summarize, saveReport, listReports, type Trial } from '../src/golden.js';

// The HTTP peer has no workspace access. Only verified runtime writes can solve the task.
it('meters HTTP tool calls and reports a regression when an upstream claims completion without writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'oagent-model-'));
  const requests: { url?: string; auth?: string; messages: { role: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, model } = JSON.parse(body);
    requests.push({ url: req.url, auth: req.headers.authorization, messages });
    const initial = model === 'fixture-pass' && !messages.some((m: { role: string }) => m.role === 'tool');
    const files = [
      ['service.js', 'i=>({value:Math.max(0,(i.page-1)*i.size)})'],
      ['test.json', '{"input":{"page":0,"size":5},"expected":0}'],
    ];
    const calls = files.map(([path, content], i) => ({
      id: 'file' + i,
      type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path, content }) },
    }));
    const message = initial
      ? { role: 'assistant', content: null, tool_calls: calls }
      : { role: 'assistant', content: 'Done' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model,
        choices: [{ message, finish_reason: initial ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 30, completion_tokens: 10, total_tokens: 110 },
      }),
    );
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing TCP address');
    vi.stubEnv('DEEPSEEK_BASE_URL', 'http://127.0.0.1:' + address.port + '/v1');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    async function run(model: string) {
      const trial: Trial = {
        caseId: 'paging',
        title: 'Paging',
        category: 'backend',
        passed: false,
        durationMs: 0,
        promptTokens: 0,
        cachedPromptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
      };
      const workspace = await mkdtemp(join(root, 'trial-'));
      try {
        await exercise(workspace, trial, liveClient('deepseek', model));
        trial.passed = true;
      } catch (error) {
        trial.failureReason = String(error);
      }
      return trial;
    }
    const success = await run('fixture-pass');
    expect(success).toMatchObject({
      passed: true, promptTokens: 200, cachedPromptTokens: 60, completionTokens: 20, totalTokens: 220,
    });
    expect(requests[0]).toMatchObject({ url: '/v1/chat/completions', auth: 'Bearer fixture-only' });
    expect(requests[1].messages.filter((m) => m.role === 'tool')).toHaveLength(2);
    const baseline = summarize('live_model', 'fixture-pass', [success]);
    const failure = await run('fixture-fail');
    expect(failure).toMatchObject({ passed: false, totalTokens: 330, cachedPromptTokens: 90 });
    const report = summarize('live_model', 'fixture-fail', [failure], baseline);
    expect(report).toMatchObject({ promptTokens: 300, cachedPromptTokens: 90, completionTokens: 30,
      totalTokens: 330, cacheHitRate: 0.3, comparison: { tokenDelta: 110, cacheHitRateDelta: 0 } });
    expect(report.comparison?.regressions).toEqual(['paging']);
    const out = await saveReport(root, report);
    expect(await listReports(root)).toEqual([report]);
    expect(await readFile(join(out, 'report.md'), 'utf8')).toContain('Regressions paging');
    expect(await readFile(join(out, 'report.json'), 'utf8')).not.toContain('fixture-only');
  } finally {
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
