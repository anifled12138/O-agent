import { readFileSync } from 'node:fs';
import type { ProviderConfig } from './client.js';

interface Rate { input: number; cached: number; output: number }
type Prices = Record<string, Rate>;

// USD per million text tokens. DeepSeek uses peak rates. No storage, tool or cache-write fees.
// https://developers.openai.com/api/docs/models/gpt-5-mini
// https://platform.claude.com/docs/en/about-claude/pricing
// https://ai.google.dev/gemini-api/docs/pricing
// https://api-docs.deepseek.com/quick_start/pricing
const defaults: Prices = {
  'openai/gpt-5-mini': { input: 0.25, cached: 0.025, output: 2 },
  'anthropic/claude-sonnet-4-6': { input: 3, cached: 0.3, output: 15 },
  'anthropic/claude-sonnet-4-5': { input: 3, cached: 0.3, output: 15 },
  'anthropic/claude-opus-4-6': { input: 5, cached: 0.5, output: 25 },
  'gemini/gemini-2.5-flash-lite': { input: 0.1, cached: 0.01, output: 0.4 },
  'deepseek/deepseek-flash': { input: 0.3, cached: 0.006, output: 1.2 },
  'deepseek/deepseek-v4-flash': { input: 0.3, cached: 0.006, output: 1.2 },
  'deepseek/deepseek-v4-pro': { input: 1.32, cached: 0.044, output: 3.96 },
};

let snapshot = { currency: 'USD', unit: 1000000, prices: defaults, refreshedAt: new Date().toISOString(), source: 'bundled' };
export const referencePrices = () => structuredClone(snapshot);

export function effectiveRates(config: ProviderConfig) {
  return config.rates ?? snapshot.prices[config.kind + '/' + config.model];
}

// Only operators configure the local feed. A malformed update leaves the last good table active.
export function refreshPrices(file = process.env.HARNESS_PRICES_FILE) {
  const prices = { ...defaults };
  if (file) {
    const rows = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Prices;
    if (!rows || Array.isArray(rows) || !Object.keys(rows).length) throw new Error('价格表为空');
    for (const [key, rate] of Object.entries(rows)) {
      if (!/^[a-z-]+\/[^\s]+$/.test(key) || !rate ||
          ![rate.input, rate.cached, rate.output].every(n => Number.isFinite(n) && n >= 0))
        throw new Error('价格表格式无效');
      prices[key] = { input: rate.input, cached: rate.cached, output: rate.output };
    }
  }
  snapshot = { ...snapshot, source: file ? 'file' : 'bundled', prices, refreshedAt: new Date().toISOString() };
  return referencePrices();
}
