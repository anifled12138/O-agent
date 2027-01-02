import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  catalog,
  constrain,
  getCatalogMetadata,
  inferModelDefaults,
  initModelCatalogCache,
  lookupExternalCatalog,
  normalizeCatalogCandidates,
  parseModelsDevApi,
  refreshModelCatalog,
  resetModelCatalogForTest,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  resetModelCatalogForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('models.dev catalog snapshot, normalization and cache', () => {
  it('normalizes slash-namespace prefixes and release/tag suffixes without arbitrary substring matches', () => {
    expect(normalizeCatalogCandidates('MiniMax/MiniMax-M1')).toContain('minimax-m1');
    expect(normalizeCatalogCandidates('ZHIPU/glm-4.5')).toContain('glm-4.5');
    expect(normalizeCatalogCandidates('Pro/deepseek-ai/DeepSeek-V3:free')).toEqual(
      expect.arrayContaining(['pro/deepseek-ai/deepseek-v3', 'deepseek-ai/deepseek-v3', 'deepseek-v3']),
    );
    expect(normalizeCatalogCandidates('openai/gpt-5.2-2025-12-11')).toContain('gpt-5.2');
    // Never match arbitrary hyphen prefixes by substring
    expect(normalizeCatalogCandidates('proxy-gpt-5')).toEqual(['proxy-gpt-5']);
    expect(lookupExternalCatalog('proxy-gpt-5')).toEqual({});
  });

  it('resolves domestic and relay models from bundled models.dev snapshot', () => {
    const meta = getCatalogMetadata();
    expect(meta.origin).toBe('bundled');
    expect(meta.modelCount).toBeGreaterThan(1000);

    const minimax = catalog('openai-compatible', 'MiniMax/MiniMax-M1');
    expect(minimax.native).toBe(1000000);
    expect(minimax.output).toBe(128000);

    const glm = catalog('openai-compatible', 'ZHIPU/glm-4.5');
    expect(glm.native).toBe(131072);
    expect(glm.reasoning).toBe(true);

    const kimi = inferModelDefaults('vanchin/kimi-k2', 'openai-compatible');
    expect(kimi.contextWindow).toBe(131072);

    // Local vendor overrides win over external snapshot for protocol/capability corrections
    const dsReasoner = catalog('deepseek', 'deepseek-reasoner');
    expect(dsReasoner.tools).toBe(true);
    expect(dsReasoner.output).toBe(65536);
    expect(dsReasoner.reasoning).toBe(true);
  });

  it('respects user manual contextWindow over catalog native while keeping deployed limits hard', () => {
    // Unset contextWindow -> falls back to catalog native
    const inferred = constrain(
      { id: 'gpt-5', enabled: true, contextWindow: 0, supportsVision: true, supportsReasoning: true },
      'openai',
      '',
    );
    expect(inferred.contextWindow).toBe(400000);
    expect(inferred.limits?.native).toBe(400000);

    // Explicit user override above catalog native -> respected
    const overridden = constrain(
      { id: 'gpt-5', enabled: true, contextWindow: 1000000, supportsVision: true, supportsReasoning: true },
      'openai',
      '',
    );
    expect(overridden.contextWindow).toBe(1000000);
    expect(overridden.limits?.native).toBe(400000);

    // Observed deployed server limit -> remains a hard ceiling
    const deployedCapped = constrain(
      { id: 'gpt-5', enabled: true, contextWindow: 1000000, supportsVision: true, supportsReasoning: true },
      'openai-compatible',
      '',
      { deployed: 65536 },
    );
    expect(deployedCapped.contextWindow).toBe(65536);
  });

  it('refreshes from remote models.dev, strips pricing, persists cache across restart, and survives failures', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'o-catalog-'));
    tempDirs.push(dir);
    const cacheFilePath = join(dir, 'model-catalog-cache.json');

    const remotePayload = {
      openai: {
        models: {
          'brand-new-2027-model': {
            id: 'brand-new-2027-model',
            limit: { context: 512000, output: 65536 },
            modalities: { input: ['text', 'image'] },
            reasoning: true,
            tool_call: true,
            cost: { input: 9.99, output: 19.99 },
          },
        },
      },
    };

    const parsed = parseModelsDevApi(remotePayload);
    expect(parsed.models['brand-new-2027-model']).toEqual({ c: 512000, o: 65536, v: 1, r: 1, t: 1 });
    expect(JSON.stringify(parsed)).not.toContain('9.99');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(remotePayload));
    const refreshed = await refreshModelCatalog({ cacheFilePath });
    expect(refreshed.origin).toBe('remote');
    expect(refreshed.modelCount).toBe(1);
    expect(catalog('openai-compatible', 'vanchin/brand-new-2027-model')).toMatchObject({
      native: 512000,
      output: 65536,
      vision: true,
      reasoning: true,
      tools: true,
    });

    // Verify persisted file on disk
    const persistedRaw = await readFile(cacheFilePath, 'utf8');
    expect(persistedRaw).toContain('brand-new-2027-model');
    expect(persistedRaw).not.toContain('9.99');

    // Failed subsequent refresh preserves existing active catalog
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(refreshModelCatalog({ cacheFilePath })).rejects.toThrow(/503/);
    expect(catalog('openai-compatible', 'brand-new-2027-model').native).toBe(512000);

    // Simulate process restart: reset in-memory state and reload from persisted cache file
    resetModelCatalogForTest();
    expect(catalog('openai-compatible', 'brand-new-2027-model')).toEqual({});

    const reloaded = await initModelCatalogCache({ cacheFilePath, skipNetwork: true });
    expect(reloaded.origin).toBe('cache');
    expect(catalog('openai-compatible', 'brand-new-2027-model').native).toBe(512000);
  });
});
