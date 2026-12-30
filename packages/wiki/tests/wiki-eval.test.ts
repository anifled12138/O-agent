import { describe, expect, it } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { ReActDagEngine } from '@harness/dag';
import { DomainWikiEngine } from '../src/engine.js';
import { ABLATION_PRESETS, EvolutionEvalEngine } from '@harness/eval';

describe('Domain Wiki Post-Task Reviewer, SOP-to-DAG Compilation & Paired A/B Eval', () => {
  it('distills SOP, filters by environment fingerprint, and compiles fast-path DAG', async () => {
    const kernel = new Microkernel('rt_wiki');
    const dag = new ReActDagEngine(kernel);
    const wiki = new DomainWikiEngine(kernel);

    const g = dag.createGraph({
      taskId: 't_wiki_1',
      title: 'Deploy Ubuntu Service',
      rootGoal: 'Configure and start service',
      nodes: [
        { id: 's1', title: 'Check config', goal: 'Validate env file', status: 'succeeded' },
        { id: 's2', title: 'Start daemon', goal: 'Launch systemd unit', status: 'succeeded' },
      ],
      edges: [{ from: 's1', to: 's2', kind: 'control' }],
    });
    g.status = 'succeeded';

    const linuxEnv = { os: 'linux', arch: 'x64', nodeVersion: 'v22.16.0', runtimeKind: 'cloud' as const, installedCapabilitiesDigest: 'd1' };
    const winEnv = { os: 'win32', arch: 'x64', nodeVersion: 'v22.16.0', runtimeKind: 'local' as const, installedCapabilitiesDigest: 'd1' };

    const candidate = await wiki.reviewCompletedTask({
      graph: g,
      recoveryHistory: [],
      domain: 'devops',
      intentTags: ['ubuntu', 'deploy', 'systemd'],
      env: linuxEnv,
    });
    expect(candidate.status).toBe('candidate');

    expect(wiki.retrieve({ query: 'deploy', env: linuxEnv })).toEqual([]);
    const stable = await wiki.mergeCandidate(candidate.id);
    expect(stable.status).toBe('stable');

    // Incompatible entries must not consume the retrieval budget.
    const linuxHits = wiki.retrieve({ query: 'deploy ubuntu systemd', env: linuxEnv });
    expect(linuxHits[0]?.useFastPath).toBe(true);

    const winHits = wiki.retrieve({ query: 'deploy ubuntu systemd', env: winEnv });
    expect(winHits).toEqual([]);

    await wiki.upsertEntry({ ...stable, envConstraints: { requiredCapabilities: ['deploy'], runtimeKind: ['cloud'] } });
    expect(wiki.retrieve({ query: 'deploy', env: linuxEnv, availableCapabilities: [] })).toEqual([]);
    expect(wiki.retrieve({ query: 'deploy', env: winEnv, availableCapabilities: ['deploy'] })).toEqual([]);
    expect(wiki.retrieve({ query: 'deploy', env: linuxEnv, availableCapabilities: ['deploy'] })).toHaveLength(1);

    // Compile stable SOP directly into Fast-Path DAG skeleton
    const fastDag = wiki.compileSopToDag({
      entry: stable,
      taskId: 't_wiki_2',
      rootGoal: 'Deploy again fast',
      dagEngine: dag,
    });
    expect(fastDag.compiledFromWikiId).toBe(stable.id);
    expect(Object.keys(fastDag.nodes)).toHaveLength(2);
  });

  it('runs paired A/B evaluation with 95% Bootstrap CI and blocks regressed promotion', async () => {
    const kernel = new Microkernel('rt_eval');
    const evalEngine = new EvolutionEvalEngine(kernel);

    const base = evalEngine.registerGeneration({
      name: 'Seed',
      systemPromptTemplate: 'seed',
      ablationFlags: ABLATION_PRESETS.seed_baseline,
      status: 'stable',
    });
    const better = evalEngine.registerGeneration({
      name: 'Full V2',
      systemPromptTemplate: 'full',
      ablationFlags: ABLATION_PRESETS.full_harness,
      status: 'candidate',
    });

    const cases = [
      { id: 'c1', domain: 'Search' as const, sourceBenchmark: 'BrowseComp', title: 'S1', goal: 'g1' },
      { id: 'c2', domain: 'Office' as const, sourceBenchmark: 'GDPval', title: 'O1', goal: 'g2' },
      { id: 'c3', domain: 'General' as const, sourceBenchmark: 'Claw-Eval', title: 'G1', goal: 'g3' },
    ];

    const report = await evalEngine.runPairedExperiment({
      title: 'A/B Test',
      baselineGenerationId: base.id,
      candidateGenerationId: better.id,
      cases,
      runner: async (_c, gen) => ({
        succeeded: gen.id === better.id,
        score: gen.id === better.id ? 1 : 0,
        totalTokens: gen.id === better.id ? 3000 : 12000,
        cachedTokens: gen.id === better.id ? 2100 : 500,
        stepsExecuted: 6,
        repeatedSteps: 0,
        preservedStepsAfterFault: 4,
        durationMs: 200,
        securityViolations: 0,
      }),
    });

    expect(report.summary?.recommendation).toBe('promote');
    expect(report.summary?.tokenReductionRatio).toBe(0.75);
    expect(report.summary?.bootstrapCi95[0]).toBeGreaterThan(0);

    const promoted = evalEngine.promoteGeneration({
      experimentId: report.id,
      candidateGenerationId: better.id,
    });
    expect(promoted.status).toBe('stable');
    expect(() => evalEngine.promoteGeneration({experimentId:report.id,candidateGenerationId:better.id}))
      .toThrow(/Stale experiment/);
    promoted.status = 'candidate';
    expect(evalEngine.getStableGeneration()?.status).toBe('stable');
    expect(evalEngine.getStableGeneration()?.id).toBe(better.id);
  });
});

it('keeps distinct SOPs that share read_file and revises only the same title', async () => {
  const kernel = new Microkernel('wiki');
  const engine = new DomainWikiEngine(kernel);
  const review = (title: string) => engine.reviewCompletedTask({
    graph: { taskId: title, title, status: 'succeeded', edges: [], nodes: {
      read: { id: 'read', title, goal: title, status: 'succeeded', toolName: 'read_file',
        effectClass: 'read_only', postVerifiers: [] },
    } },
    intentTags: ['read_file'], domain: 'workspace', recoveryHistory: [],
    env: { os: 'linux', arch: 'x64', nodeVersion: 'v22', runtimeKind: 'cloud', installedCapabilitiesDigest: 'd' },
  });
  const a = await review('Build the client');
  const b = await review('Audit SQL');
  expect(a.id).not.toBe(b.id);
  expect(a.slug).not.toBe(b.slug);
  expect(engine.getEntry(a.id)).toEqual(a);
  expect(await review('audit SQL')).toMatchObject({ id: b.id, version: 2 });
  expect(engine.listEntries()).toHaveLength(2);
});
