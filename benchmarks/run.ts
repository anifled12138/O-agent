import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { reportDir, saveReport, scenarios, summarize, type Trial } from '@harness/eval';
import { exercise } from './cases.js';
import { liveClient } from './runtime.js';

const { values } = parseArgs({
  options: {
    provider: { type: 'string' },
    model: { type: 'string' },
    baseline: { type: 'string' },
    out: { type: 'string' },
    rates: { type: 'string' },
    concurrency: { type: 'string', default: '1' },
  },
});
const provider = values.provider ?? 'mock';
if (provider === 'mock' && values.model) throw Error('Pass --provider when specifying a live model');

const concurrency = Number(values.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > scenarios.length)
  throw Error('Concurrency must be between 1 and ' + scenarios.length);
const prices = (values.rates ?? process.env.HARNESS_EVAL_RATES)
  ?.split(',')
  .map((v) => (v.trim() ? Number(v) : NaN));
if (prices && (prices.length !== 3 || prices.some((n) => !Number.isFinite(n) || n < 0)))
  throw Error('Expected --rates input,cached,output in USD per million tokens');
const live = provider === 'mock' ? undefined : liveClient(provider, values.model ?? '', prices);
const baseline = values.baseline ? JSON.parse(await readFile(values.baseline, 'utf8')) : undefined;
const mode = live ? 'live_model' : 'mock';
const model = live ? provider + '/' + live.config.model : 'replay-v1';
const trials: Trial[] = scenarios.map(([caseId, title, category]) => ({
  caseId,
  title,
  category,
  passed: false,
  durationMs: 0,
  promptTokens: 0,
  completionTokens: 0,
  cachedPromptTokens: 0,
  totalTokens: 0,
}));
if (baseline) summarize(mode, model, trials, baseline); // Reject incompatible baselines before paying for calls.
const queue = [...trials];
async function worker() {
  for (let trial; (trial = queue.shift()); ) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'oagent-golden-'));
    const started = Date.now();
    try {
      await exercise(root, trial, live);
      trial.passed = true;
    } catch (error) {
      const reason = String(error).slice(0, 650);
      trial.failureReason = live?.config.apiKey ? reason.replaceAll(live.config.apiKey, '[redacted]') : reason;
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
    trial.durationMs = Date.now() - started;
    if (!live) trial.estimatedCost = 0;
    console.log(trial.caseId, trial.passed ? 'PASS' : trial.failureReason);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const report = summarize(mode, model, trials, baseline);
const dir = await saveReport(values.out ?? reportDir(process.env.HARNESS_DATA_DIR || 'data-v2'), report);
console.log(report.passedCases + '/' + report.totalCases, dir);
if (report.passedCases !== report.totalCases) process.exitCode = 1;
