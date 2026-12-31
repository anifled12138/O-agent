import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  goldenSuite, listReports, omemoryBenchSuite, reportDir, saveReport, summarize, v3RegressionSuite,
  type EvalRunReport,
} from '@harness/eval';
import { estimateTextTokens, isCoreTool } from '@harness/runtime';
import { auditCapabilitySource } from '@harness/sandbox';
import { HarnessServerApp } from '../src/app.js';
import type { PortablePluginBundlePackage } from '../src/plugin-bundle.js';
import { scanUi, validPanel } from '../src/plugins/ui-plugin-files.js';

let dir: string;
let server: HarnessServerApp;
const bundles = '/api/v2/plugin-bundles';
const panels = '/api/v2/ui-plugins/panels';
const evalApi = '/api/v2/eval/';

async function start() {
  server = new HarnessServerApp({ dataDir: dir, runtimeKind: 'local', runtimeId: 'm6',
    runtimeName: 'Regression', masterSecret: 'm6-test-only', authToken: 'm6-token' });
  await server.init();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'm6-test-'));
  vi.stubEnv('HARNESS_EVAL_DIR', '');
  await start();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await server.shutdown();
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

async function restart() {
  await server.shutdown();
  await start();
}

async function api(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', status = 200) {
  const res = await server.app.request(path, { method, body: JSON.stringify(body),
    headers: { Authorization: 'Bearer m6-token', 'Content-Type': 'application/json' } });
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}

it('runs all five gates and reads back independent reports for all three suites after restart', async context => {
  const root = reportDir(dir);
  expect((await server.app.request(evalApi + 'run', { method: 'POST' })).status).toBe(401);
  const golden = summarize('mock', 'offline', [{ caseId: 'invoice', title: 'Invoice', category: 'backend',
    durationMs: 1, passed: true, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, totalTokens: 0 }]);
  await saveReport(root, golden);
  const memory = (await api(evalApi + 'run', {})).report;
  expect(memory.suiteId).toBe('omemory-bench');
  const { ok, report }: { ok: boolean; report: EvalRunReport } = await api(evalApi + 'run', { suiteId: 'v3-regression' });
  expect(report.cases.map(c => c.caseId)).toEqual([
    'coding-fix-and-diagnostics', 'browser-e2e-gate', 'omemory-v2-bench', 'thin-harness-schema-budget',
    'kv-cache-prefix-stability',
  ]);
  if (report.cases[1].failureReason?.startsWith('Chromium unavailable') &&
      !process.env.HARNESS_BROWSER_PATH && process.env.HARNESS_BROWSER_E2E !== '1') {
    expect(ok).toBe(false);
    expect(report.passedCases).toBe(4);
    context.skip(report.cases[1].failureReason);
  }
  for (const trial of report.cases) {
    expect(trial.passed, trial.caseId + ' ' + trial.failureReason).toBe(true);
    expect(trial.durationMs).toBeGreaterThan(0);
  }
  expect(ok).toBe(true);
  expect(report).toMatchObject({ suiteId: 'v3-regression', passRate: 1, passedCases: 5, totalCases: 5, totalTokens: 0 });
  expect(report.cases[0].title).toContain('streamedCommands=2');
  expect(report.cases[1].title).toContain('failed=1, repaired=1');
  expect(report.cases[2].title).toContain('10/10');
  expect(report.cases[4].title).toMatch(/turns=3, requests=7, prefixBytes=[1-9]\d*, identical=100%/);
  const core = server.kernel.listActiveCapabilities().filter(isCoreTool);
  const tokens = estimateTextTokens(JSON.stringify(core.map(t => ({
    name: t.name, description: t.description, parameters: t.inputSchema,
  }))));
  expect(core.map(t => t.name)).toContain('tool_search');
  expect(core.length).toBeLessThanOrEqual(12);
  expect(tokens).toBeLessThanOrEqual(2000);
  const metrics = 'coreToolCount=' + core.length + ', schemaTokens=' + tokens;
  expect(report.cases[3].title).toContain(metrics);
  const path = join(root, report.suiteId, report.runId);
  expect(JSON.parse(await readFile(join(path, 'report.json'), 'utf8'))).toEqual(report);
  const markdown = await readFile(join(path, 'report.md'), 'utf8');
  expect(markdown).toContain(metrics);
  expect(markdown).toContain('Passed 5/5 (100.00%) | Tokens 0');
  expect(server.store.memory.list()).toEqual([]);
  const verify = async () => {
    expect(await api(evalApi + 'suites')).toEqual({ suites: [
      { ...goldenSuite, lastRun: golden }, { ...omemoryBenchSuite, lastRun: memory },
      { ...v3RegressionSuite, caseCount: 5, lastRun: report },
    ] });
    expect(await api(evalApi + 'runs')).toEqual({ runs: [report, memory, golden] });
    expect(await api(evalApi + 'runs/' + report.runId)).toEqual(report);
  };
  await verify();
  await expect(saveReport(root, { ...report, modelId: 'collision' })).rejects.toThrow();
  await expect(saveReport(root, { ...report, runId: randomUUID(), passedCases: 0 })).rejects.toThrow(/verification/);
  expect(await readdir(join(root, report.suiteId))).toEqual([report.runId]);
  expect(await listReports(root)).toEqual([report, memory, golden]);
  await restart();
  await verify();
}, 90000);

it('persists a failed browser launch without crediting the gate or dropping later checks', async () => {
  vi.stubEnv('HARNESS_BROWSER_PATH', join(dir, 'missing-chromium'));
  const { ok, report }: { ok: boolean; report: EvalRunReport } = await api(evalApi + 'run', { suiteId: 'v3-regression' });
  expect(ok).toBe(false);
  expect(report, JSON.stringify(report.cases.filter(c => !c.passed))).toMatchObject({
    passedCases: 4, totalCases: 5, passRate: 0.8,
  });
  expect(report.cases[1]).toMatchObject({ caseId: 'browser-e2e-gate', passed: false,
    failureReason: expect.stringContaining('HARNESS_BROWSER_PATH') });
  expect(await api(evalApi + 'runs/' + report.runId)).toEqual(report);
}, 60000);

async function loadExample(name: string): Promise<PortablePluginBundlePackage> {
  const pack = fileURLToPath(new URL('../../../examples/plugin-bundles/pack.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [pack, name], { windowsHide: true });
  const pkg: PortablePluginBundlePackage = JSON.parse(stdout);
  const { manifest, files } = pkg;
  expect(pkg.format).toBe('o-agent-plugin-bundle/v2');
  for (const [key, source] of Object.entries(files)) if (key.startsWith('ui/')) scanUi(key, source);
  expect(manifest.apiVersion).toBe(2);
  for (const tool of manifest.tools!) {
    expect(tool.tier).toBe('L1_FRAGMENT');
    expect(auditCapabilitySource(files[tool.entry], 'L1_FRAGMENT')).toMatchObject({ passed: true, issues: [] });
  }
  for (const panel of manifest.uiPanels ?? []) expect(validPanel(panel)).toBe(true);
  return pkg;
}

async function invoke(name: string, args: Record<string, unknown>) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { taskId: 'm6', nodeId: 'local', runtimeId: 'm6',
      workspaceDir: dir, toolCallId: randomUUID() })).output;
  } finally {
    await lease.release();
  }
}

async function install(pkg: PortablePluginBundlePackage) {
  const { id, version, tools } = pkg.manifest;
  await api(bundles + '/import', pkg);
  expect(server.pluginBundleManager.getBundle(id)).toMatchObject({ version, enabled: true, lifecycleState: 'mounted' });
  expect((await api(bundles + '/' + id + '/source'))).toEqual({ manifest: pkg.manifest, files: pkg.files });
  for (const tool of tools!) {
    const mounted = server.kernel.listActiveCapabilities().filter(c => c.name === tool.name);
    expect(mounted).toMatchObject([{ id: 'bundle.' + id + '.' + tool.name, version, tier: 'L1_FRAGMENT' }]);
    expect(isCoreTool(mounted[0])).toBe(false);
  }
}

it('hot-mounts audited examples, upgrades and rolls back live tools and revokes panels on uninstall', async () => {
  const health = await loadExample('service-health-monitor');
  const review = await loadExample('git-pr-review-helper');
  const vision = await loadExample('vision-ocr-profile-helper');
  const upgrade = await loadExample('service-health-monitor-v1.1.0');
  const packages = [health, review, vision];
  const id = 'official:service-health-monitor';
  const plugin = bundles + '/' + id;
  const panel = '/api/v2/ui-panels/' + id;
  const ticket = async () => (await api(panel + '/health/ticket', {})).entryUrl;
  const sample = (pkg: PortablePluginBundlePackage) => pkg.manifest.tools![0].sampleInput!;
  const checkHealth = async (version: string) => {
    expect((await api(plugin + '/lifecycle')).summary.activeVersion).toBe(version);
    expect((await api(panels)).panels).toMatchObject([{ pluginId: id, version, panelId: 'health',
      permissions: ['invoke_own_tools'], renderMode: 'sandbox_html' }]);
    expect(await api('/api/v2/ui-panels')).toEqual(await api(panels));
    const url = await ticket();
    const response = await server.app.request(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("OAgentBridge.invokeTool('parse_service_log'");
    return url;
  };
  expect((await api(panels)).panels).toEqual([]);
  for (const pkg of packages) await install(pkg);
  const first = await checkHealth('1.0.0');
  const expected = { totalLines: 3, errors: 1, warnings: 1, http5xx: 1,
    sampleErrors: ['ERROR 502 upstream timeout'], healthy: false };
  expect(await invoke('parse_service_log', sample(health))).toEqual(expected);
  expect((await api(panel + '/invoke/parse_service_log', { panelId: 'health', args: sample(health) })).output)
    .toEqual(expected);
  const skill = server.pluginBundleManager.getBundle('official:git-pr-review-helper')!.skills;
  expect(skill).toMatchObject([{ name: 'pr-review', content: review.files['skills/pr-review.md'] }]);
  expect(skill[0].content).toContain('analyze_diff_risk');
  expect(await invoke('analyze_diff_risk', sample(review))).toMatchObject({
    riskLevel: 'high', score: 45, findings: ['auth'], checklist: [expect.stringContaining('denied')],
  });
  expect(await invoke('analyze_diff_risk', {
    diffText: '+++ b/migrations/1.sql\n+DROP TABLE accounts\n+encrypt()\n+it.skip("review")\n' + '-old\n'.repeat(100),
  })).toMatchObject({ score: 100, findings: expect.arrayContaining(['migration', 'sql', 'crypto', 'skipped-test', 'large-deletion']) });
  expect(await invoke('analyze_diff_risk', { diffText: '-it.skip("case")\n+it("case")' }))
    .toMatchObject({ score: 0, riskLevel: 'low', findings: [] });
  const settings = bundles + '/official:vision-ocr-profile-helper/settings';
  expect((await api(settings)).settings).toMatchObject({ schema: vision.manifest.settingsSchema,
    values: { joinWrappedLines: false, normalizePunctuation: true } });
  expect(await invoke('normalize_ocr_text', sample(vision))).toEqual({ text: '第一行截图文字\n\n第二行' });
  const text = '第 一\r\n行！\n\n\nNext\nline';
  const normalize = async () => invoke('normalize_ocr_text', { text, settings: (await api(settings)).settings.values });
  expect(await normalize()).toEqual({ text: '第一\n行!\n\nNext\nline' });
  await api(settings, { values: { joinWrappedLines: true, normalizePunctuation: false } }, 'PUT');
  await api(settings, { values: { joinWrappedLines: 'yes' } }, 'PUT', 400);
  expect(await normalize()).toEqual({ text: '第一行！\n\nNext line' });

  const logs = { logText: Array.from({ length: 20 }, (_, i) => 'INFO latency=' + (20 - i) + 'ms').join('\n') };
  const original = await invoke('parse_service_log', logs);
  expect(original).toEqual({ totalLines: 20, errors: 0, warnings: 0, http5xx: 0, healthy: true, sampleErrors: [] });
  const invalid = structuredClone(upgrade);
  // Fail during the actual switch, after the old bundle has been unmounted.
  invalid.manifest.version = '1.0.1';
  invalid.manifest.tools!.push({ ...invalid.manifest.tools![0], name: 'analyze_diff_risk' });
  const rejected = await api(bundles + '/import', invalid, 'POST', 400);
  expect(rejected.error).toContain('Duplicate capability');
  expect((await api(plugin + '/lifecycle')).summary.activeVersion).toBe('1.0.0');
  expect(await invoke('parse_service_log', logs)).toEqual(original);
  expect(await invoke('analyze_diff_risk', sample(review))).toMatchObject({ findings: ['auth'] });
  expect((await server.app.request(first)).status).toBe(200);

  await install(upgrade);
  expect((await server.app.request(first)).status).toBe(403);
  const second = await checkHealth('1.1.0');
  expect(await invoke('parse_service_log', logs)).toEqual({ ...original, p95LatencyMs: 19 });
  expect(await invoke('parse_service_log', sample(upgrade))).toMatchObject({ p95LatencyMs: 123 });
  expect(await invoke('parse_service_log', sample(health))).toEqual({ ...expected, p95LatencyMs: null });
  await api(plugin + '/rollback', { version: '1.0.0' });
  expect((await server.app.request(second)).status).toBe(403);
  const third = await checkHealth('1.0.0');
  expect(await invoke('parse_service_log', logs)).toEqual(original);
  for (const pkg of packages) {
    await api(bundles + '/' + pkg.manifest.id, undefined, 'DELETE');
    expect(server.pluginBundleManager.getBundle(pkg.manifest.id)).toBeUndefined();
    const name = pkg.manifest.tools![0].name;
    expect(server.kernel.listActiveCapabilities().some(c => c.name === name)).toBe(false);
    await expect(invoke(name, sample(pkg))).rejects.toThrow(/not found/);
  }
  expect((await server.app.request(third)).status).toBe(403);
  expect((await api(panels)).panels).toEqual([]);
  expect((await api(bundles)).bundles).toEqual([]);
  await restart();
  expect((await api(panels)).panels).toEqual([]);
  expect((await api(bundles)).bundles).toEqual([]);
});

it('restores the persisted OCR profile and runs it through the remounted L1 fragment', async () => {
  const vision = await loadExample('vision-ocr-profile-helper');
  await install(vision);
  const url = bundles + '/' + vision.manifest.id + '/settings';
  const values = { joinWrappedLines: true, normalizePunctuation: false };
  await api(url, { values }, 'PUT');
  await restart();
  const settings = (await api(url)).settings.values;
  expect(settings).toEqual(values);
  expect(await invoke('normalize_ocr_text', { text: '文\n字！', settings })).toEqual({ text: '文字！' });
});
