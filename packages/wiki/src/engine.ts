import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  computeDigest,
  newId,
  type DAGGraph,
  type EnvFingerprint,
  type RecoveryPlan,
  type WikiAntiPattern,
  type WikiEntry,
  type WikiRetrievalResult,
  type WikiSOPStep,
} from '@harness/protocol';
import type { Microkernel } from '@harness/kernel';
import type { ReActDagEngine } from '@harness/dag';

/**
 * Formats a structured WikiEntry into human-readable Markdown with YAML frontmatter.
 */
export function renderWikiMarkdown(entry: WikiEntry): string {
  const lines: string[] = [
    '---',
    `id: ${entry.id}`,
    `slug: ${entry.slug}`,
    `title: ${JSON.stringify(entry.title)}`,
    `domain: ${entry.domain}`,
    `status: ${entry.status}`,
    `version: ${entry.version}`,
    `confidence: ${entry.confidence.toFixed(3)}`,
    `branch: ${entry.branchName}`,
    `intent_tags: [${entry.intentTags.join(', ')}]`,
    `updated_at: ${entry.updatedAt}`,
    '---',
    '',
    `# ${entry.title}`,
    '',
    '## Preconditions',
    ...(entry.preconditions.length > 0 ? entry.preconditions.map((p) => `- ${p}`) : ['- None']),
    '',
    '## Standard Operating Procedure (SOP)',
    ...entry.sopSteps.map(
      (s) =>
        `${s.order}. **${s.title}** (\`${s.recommendedCapability ?? 'llm'}\`, \`${s.effectClass}\`): ${s.goal}`,
    ),
    '',
    '## Failure Anti-Patterns',
    ...(entry.antiPatterns.length > 0
      ? entry.antiPatterns.map(
          (a) =>
            `- **Trigger**: ${a.trigger} | **Recovery**: ${a.recoveryAction} | **Defense**: ${a.defenseAssertion}`,
        )
      : ['- None recorded yet']),
    '',
    `## Evidence (${entry.evidenceRefs.length})`,
    ...entry.evidenceRefs.map((e) => `- Task \`${e.taskId}\`: ${e.outcome} (${e.recordedAt})`),
    '',
  ];
  return lines.join('\n');
}

/**
 * Structured Domain Wiki Store with versioned branches, conflict isolation,
 * environment-fingerprinted staged retrieval, Post-Task Reviewer, and SOP-to-DAG compilation.
 */
export class DomainWikiEngine {
  private readonly entries = new Map<string, WikiEntry>();
  private readonly history = new Map<string, WikiEntry[]>();

  constructor(
    private readonly kernel: Microkernel,
    private readonly wikiDir?: string,
  ) {}

  listEntries(status?: WikiEntry['status']): WikiEntry[] {
    const all = Array.from(this.entries.values());
    return status ? all.filter((e) => e.status === status) : all;
  }

  getEntry(idOrSlug: string): WikiEntry | undefined {
    const direct = this.entries.get(idOrSlug);
    if (direct) return direct;
    for (const e of this.entries.values()) {
      if (e.slug === idOrSlug) return e;
    }
    return undefined;
  }

  getEntryHistory(entryId: string): WikiEntry[] {
    return [...(this.history.get(entryId) ?? [])];
  }

  async upsertEntry(entry: WikiEntry): Promise<WikiEntry> {
    const commitHash = computeDigest(entry);
    const saved: WikiEntry = { ...entry, gitCommit: commitHash };
    const prev = this.entries.get(saved.id);
    if (prev) {
      const hist = this.history.get(saved.id) ?? [];
      hist.push(prev);
      this.history.set(saved.id, hist);
    }
    this.entries.set(saved.id, saved);

    if (this.wikiDir) {
      const folder = path.join(this.wikiDir, saved.status === 'stable' ? 'stable' : 'candidates');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, `${saved.slug}.md`), renderWikiMarkdown(saved), 'utf8');
    }
    return saved;
  }

  /** Merge a reviewed candidate branch into stable Wiki knowledge. */
  async mergeCandidate(entryId: string): Promise<WikiEntry> {
    const entry = this.entries.get(entryId);
    if (!entry) throw new Error(`Wiki entry ${entryId} not found`);
    const merged = await this.upsertEntry({
      ...entry,
      status: 'stable',
      branchName: 'main',
      version: entry.version + 1,
      confidence: Math.min(0.99, Math.max(entry.confidence, 0.78)),
      updatedAt: new Date().toISOString(),
    });
    this.kernel.events.append({
      taskId: 'system',
      kind: 'wiki.merged',
      payload: { entryId: merged.id, slug: merged.slug, version: merged.version, commit: merged.gitCommit },
    });
    return merged;
  }

  /** Roll back a Wiki entry to a prior versioned revision. */
  async rollbackEntry(entryId: string, targetVersion: number): Promise<WikiEntry> {
    const hist = this.history.get(entryId) ?? [];
    const target = hist.find((h) => h.version === targetVersion);
    if (!target) {
      throw new Error(`Wiki version ${targetVersion} not found for ${entryId}`);
    }
    return this.upsertEntry({
      ...target,
      version: (this.entries.get(entryId)?.version ?? target.version) + 1,
      updatedAt: new Date().toISOString(),
    });
  }

  /**
   * Post-Task Reviewer:
   * Distills minimal effective SOP steps from succeeded DAG nodes (excluding superseded dead ends)
   * and extracts failure anti-patterns from recovery plans.
   */
  async reviewCompletedTask(params: {
    graph: Pick<DAGGraph, 'taskId' | 'status' | 'title' | 'edges'> & {
      nodes: Record<string, Pick<DAGGraph['nodes'][string],
        'id' | 'title' | 'goal' | 'toolName' | 'effectClass' | 'status' | 'postVerifiers'>>;
    };
    recoveryHistory: Pick<RecoveryPlan, 'failureClass' | 'reason' | 'failedNodeId' | 'action' | 'antiConstraint'>[];
    domain: string;
    intentTags: string[];
    env: EnvFingerprint;
  }): Promise<WikiEntry> {
    const { graph, recoveryHistory, domain, intentTags, env } = params;
    const succeededNodes = Object.values(graph.nodes).filter((n) => n.status === 'succeeded');
    const orderById = new Map<string, number>();
    succeededNodes.forEach((n, idx) => orderById.set(n.id, idx + 1));

    const sopSteps: WikiSOPStep[] = succeededNodes.map((node, idx) => {
      const deps = graph.edges
        .filter((e) => e.to === node.id && orderById.has(e.from))
        .map((e) => orderById.get(e.from)!);
      return {
        order: idx + 1,
        title: node.title,
        goal: node.goal,
        recommendedCapability: node.toolName,
        effectClass: node.effectClass,
        dependsOnOrders: deps,
        verifierHint: node.postVerifiers[0]?.description,
      };
    });

    const antiPatterns: WikiAntiPattern[] = recoveryHistory.map((plan) => ({
      id: newId('ap'),
      trigger: `${plan.failureClass}: ${plan.reason}`,
      invalidAttempt: plan.antiConstraint?.forbiddenPattern ?? plan.failedNodeId,
      recoveryAction: plan.action,
      defenseAssertion: plan.antiConstraint?.summary ?? `Avoid ${plan.failureClass}`,
    }));

    // Tool tags describe execution, not intent. Only revise the same procedure.
    const fingerprint = (title: string) => title.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
    const title = fingerprint(graph.title);
    const existing = title && Array.from(this.entries.values()).find(e =>
      e.domain === domain && fingerprint(e.title) === title &&
      (!e.envConstraints.os?.length || e.envConstraints.os.includes(env.os)) &&
      (!e.envConstraints.runtimeKind?.length || e.envConstraints.runtimeKind.includes(env.runtimeKind)));

    const now = new Date().toISOString();
    const outcome: 'succeeded' | 'recovered' | 'failed' =
      graph.status !== 'succeeded'
        ? 'failed'
        : recoveryHistory.length > 0
          ? 'recovered'
          : 'succeeded';

    if (existing) {
      const osConflict =
        existing.envConstraints.os &&
        existing.envConstraints.os.length > 0 &&
        !existing.envConstraints.os.includes(env.os);

      if (!osConflict && outcome !== 'failed') {
        const mergedEvidence = [
          ...existing.evidenceRefs,
          { taskId: graph.taskId, outcome, recordedAt: now },
        ];
        const successCount = mergedEvidence.filter((e) => e.outcome !== 'failed').length;
        const updatedConfidence = Math.min(0.98, 0.5 + 0.15 * successCount);
        const mergedAnti = [...existing.antiPatterns, ...antiPatterns];
        const saved = await this.upsertEntry({
          ...existing,
          sopSteps: sopSteps.length > 0 ? sopSteps : existing.sopSteps,
          antiPatterns: mergedAnti,
          evidenceRefs: mergedEvidence,
          confidence: updatedConfidence,
          version: existing.version + 1,
          updatedAt: now,
        });
        this.kernel.events.append({
          taskId: graph.taskId,
          kind: 'wiki.reviewed',
          payload: { entryId: saved.id, merged: true, confidence: saved.confidence },
        });
        return saved;
      }
    }

    const slugBase = `${domain}-${intentTags[0] ?? 'sop'}-${env.os}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');
    const entry: WikiEntry = {
      id: newId('wiki'),
      slug: `${slugBase}-${newId('sop')}`,
      title: graph.title,
      domain,
      intentTags,
      envConstraints: {
        os: [env.os],
        runtimeKind: [env.runtimeKind],
        requiredCapabilities: sopSteps
          .map((s) => s.recommendedCapability)
          .filter((x): x is string => Boolean(x)),
      },
      preconditions: [`Runtime OS: ${env.os}`, `Node: ${env.nodeVersion}`],
      sopSteps,
      antiPatterns,
      evidenceRefs: [{ taskId: graph.taskId, outcome, recordedAt: now }],
      confidence: outcome === 'failed' ? 0.25 : 0.65,
      status: 'candidate',
      version: 1,
      branchName: `candidate/${graph.taskId}`,
      updatedAt: now,
    };

    const saved = await this.upsertEntry(entry);
    this.kernel.events.append({
      taskId: graph.taskId,
      kind: 'wiki.candidate.created',
      payload: {
        entryId: saved.id,
        slug: saved.slug,
        sopCount: saved.sopSteps.length,
        antiPatternCount: saved.antiPatterns.length,
      },
    });
    return saved;
  }

  /**
   * 4-Stage Retrieval:
   * 1. Metadata recall (title/domain/tags)
   * 2. Environment fingerprint compatibility filter
   * 3. Evidence + confidence re-ranking
   * 4. Fast-path SOP eligibility gate
   */
  retrieve(params: {
    query: string;
    tags?: string[];
    env: EnvFingerprint;
    availableCapabilities?: string[];
    fastPathThreshold?: number;
    topK?: number;
  }): WikiRetrievalResult[] {
    const threshold = params.fastPathThreshold ?? 0.75;
    const topK = params.topK;
    const tokens = [...new Set(Array.from(new Intl.Segmenter('zh', { granularity: 'word' })
      .segment(params.query.toLowerCase()))
      .filter(t => t.isWordLike).map(t => t.segment))];
    const wantedTags = (params.tags ?? []).map((t) => t.toLowerCase());
    const availSet = new Set(params.availableCapabilities ?? []);

    const scored: WikiRetrievalResult[] = [];

    for (const entry of this.entries.values()) {
      if (entry.status !== 'stable') continue;

      // Stage 1: Metadata recall
      const haystack = [entry.title, entry.domain, ...entry.intentTags, ...entry.sopSteps.map(s => s.goal)].join(' ').toLowerCase();
      const matchedTags = entry.intentTags.filter(
        (t) => wantedTags.includes(t.toLowerCase()) || tokens.some((tok) => t.toLowerCase().includes(tok)),
      );
      const tokenHits = tokens.filter((tok) => haystack.includes(tok)).length;
      if (tokenHits === 0 && matchedTags.length === 0) continue;

      // Stage 2: Environment fingerprint filter
      const osOk =
        !entry.envConstraints.os ||
        entry.envConstraints.os.length === 0 ||
        entry.envConstraints.os.includes(params.env.os);
      const capsOk =
        !(entry.envConstraints.requiredCapabilities ?? []).some((req) => !availSet.has(req));
      const kinds = entry.envConstraints.runtimeKind;
      if (!osOk || !capsOk || (kinds?.length && !kinds.includes(params.env.runtimeKind))) continue;

      // Stage 3: Evidence + confidence re-ranking
      const textScore = Math.min(1, (tokenHits + matchedTags.length * 1.5) / Math.max(2, tokens.length));
      const evidenceBoost = Math.min(0.2, entry.evidenceRefs.length * 0.05);
      const score = Number((textScore * 0.5 + entry.confidence * 0.5 + evidenceBoost).toFixed(4));

      // Stage 4: Fast-path eligibility
      const useFastPath =
        entry.confidence >= threshold &&
        entry.sopSteps.length > 0;

      scored.push({
        entry,
        score,
        envCompatible: true,
        useFastPath,
        matchedTags,
      });
    }

    return scored.sort((a, b) => b.score - a.score).slice(0, topK);
  }

  /**
   * Fast-Path SOP-to-DAG Compiler:
   * Directly compiles a high-confidence Wiki SOP + Anti-Patterns into an executable ReAct-DAG skeleton.
   */
  compileSopToDag(params: {
    entry: WikiEntry;
    taskId: string;
    rootGoal: string;
    dagEngine: ReActDagEngine;
    toolArgsByOrder?: Record<number, Record<string, unknown>>;
    generationDigest?: string;
  }): DAGGraph {
    const orderToNodeId = new Map<number, string>();
    const nodes = params.entry.sopSteps.map((step) => {
      const id = `sop_step_${step.order}`;
      orderToNodeId.set(step.order, id);
      return {
        id,
        title: step.title,
        goal: step.goal,
        toolName: step.recommendedCapability,
        toolArgs: params.toolArgsByOrder?.[step.order],
        effectClass: step.effectClass,
        antiConstraints: params.entry.antiPatterns.map((ap) => ({
          id: ap.id,
          sourceNodeId: params.entry.id,
          failureClass: 'param_or_prompt' as const,
          summary: ap.defenseAssertion,
          forbiddenPattern: ap.invalidAttempt,
          createdAt: params.entry.updatedAt,
        })),
      };
    });

    const edges = params.entry.sopSteps.flatMap((step) =>
      step.dependsOnOrders
        .map((depOrder) => {
          const from = orderToNodeId.get(depOrder);
          const to = orderToNodeId.get(step.order);
          return from && to ? { from, to, kind: 'data' as const } : null;
        })
        .filter((e): e is { from: string; to: string; kind: 'data' } => e !== null),
    );

    const graph = params.dagEngine.createGraph({
      taskId: params.taskId,
      title: `[Fast-Path] ${params.entry.title}`,
      rootGoal: params.rootGoal,
      nodes,
      edges,
      compiledFromWikiId: params.entry.id,
      generationDigest: params.generationDigest,
    });

    this.kernel.events.append({
      taskId: params.taskId,
      kind: 'wiki.sop.compiled',
      payload: {
        wikiEntryId: params.entry.id,
        dagId: graph.id,
        stepCount: nodes.length,
      },
    });

    return graph;
  }
}
