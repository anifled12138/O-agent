import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Microkernel } from '@harness/kernel';
import { BootstrapEngine, verifyCapabilityContract, type CapabilityVerifyContract } from '@harness/bootstrap';
import { shouldSuspendImmunity } from '@harness/wiki';
import { immunityEvidence } from '../src/plugins/failure-immunity.js';
import { resolveProjectIdentity } from '../src/plugins/project-identity.js';
import type { ChatMessage } from '@harness/protocol';
import { HarnessServerApp } from '../src/app.js';

let root: string;
let server: HarnessServerApp;
async function start() {
  server = new HarnessServerApp({ dataDir: root, runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-self-ops' });
  await server.init();
}
async function restart() {
  await server.shutdown();
  await start();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'v7-ops-'));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function invoke(name: string, args = {}) {
  const lease = server.kernel.acquireLease();
  try {
    return (await lease.invoke(name, args, { workspaceDir: root, taskId: 'test', nodeId: 'local',
      runtimeId: 'local', toolCallId: name })).output;
  } finally { await lease.release(); }
}
const pluginId = 'custom.contract';
const name = 'contract_test';
const sourceCode = 'input => input.bad ? { ok: false, error: "invalid" } : { value: "ready" }';
const replacement = sourceCode.replace('ready', 'ready again');
const verifyContract: CapabilityVerifyContract = {
  smokeCase: { input: {}, expectKeys: ['value'], expectContains: 'ready' },
  negativeCase: { input: { bad: true }, expectOk: false, expectErrorContains: 'invalid' },
  permissionsScope: { executionTier: 'L1_FRAGMENT', allowedHosts: [], allowFsWrite: false, allowNetwork: false },
};
const heal = (sourceCode: string, args = {}) =>
  invoke('heal_capability', { action: 'patch', toolName: name, sourceCode, ...args });
async function create() {
  await server.pluginBundleManager.publishDraft('create', { pluginId, name, sourceCode });
  expect(await invoke(name)).toEqual({ value: 'ready' });
}

it('forges a validated contract, retains it through promotion and rejects a negative regression', async () => {
  const engine = new BootstrapEngine(new Microkernel('verify'));
  const { contract } = await engine.forgeL1Fragment({ name, sourceCode, description: name, verifyContract,
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, sampleInputs: [{ input: {} }] });
  expect(contract.verifyContract).toEqual(verifyContract);
  const candidate = { ...contract, sourceCode };
  expect(await verifyCapabilityContract(candidate, verifyContract)).toMatchObject({ ok: true });
  await expect(engine.promoteToCapsule({ capabilityId: contract.id })).rejects.toThrow('executionTier');
  const permissive = { ...verifyContract, permissionsScope: { executionTier: 'L2_CAPSULE' } };
  const second = await engine.forgeL1Fragment({ name: 'promote_me', sourceCode, description: name, verifyContract: permissive,
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, sampleInputs: [{ input: {} }] });
  await expect(engine.promoteToCapsule({ capabilityId: second.contract.id,
    candidateSourceCode: '() => ({value:"ready"})' })).rejects.toThrow('negativeCase.expectOk');
  expect((await engine.promoteToCapsule({ capabilityId: second.contract.id })).contract.verifyContract).toEqual(permissive);
  const expansions: [Partial<typeof candidate.permissions>, string][] = [
    [{ netHttpsHosts: ['extra.test'] }, 'allowedHosts'], [{ fsWritePaths: ['out'] }, 'allowFsWrite'],
  ];
  for (const [permissions, reason] of expansions) await expect(verifyCapabilityContract({ ...candidate,
    permissions: { ...candidate.permissions, ...permissions } },
    verifyContract)).rejects.toThrow(reason);
});

it('pins passing cases across restart and leaves both the archive and mounted code intact on assertion failures', async () => {
  await create();
  expect(await heal(replacement, { verifyContract })).toMatchObject({ ok: true });
  await restart();
  const versions = () => server.store.plugins.versions(pluginId);
  const before = versions();
  expect(before.find(v => v.isActive)?.manifest.tools?.[0]).toMatchObject({ verifyContract });
  for (const [code, assertion] of [
    ['() => ({value:"ready"})', 'negativeCase.expectOk'],
    [sourceCode.replace('invalid', 'other'), 'negativeCase.expectErrorContains'],
    [sourceCode.replace('value', 'other'), 'smokeCase.expectKeys'],
    [sourceCode.replace('ready', 'other'), 'smokeCase.expectContains'],
  ]) {
    expect(await heal(code)).toMatchObject({ ok: false, error: expect.stringContaining(assertion) });
    expect(versions()).toEqual(before);
    expect(await invoke(name)).toEqual({ value: 'ready again' });
    expect(await invoke(name, { bad: true })).toMatchObject({ ok: false });
  }
  expect(await invoke('diagnose_capabilities', { pluginId })).toMatchObject({
    capabilities: [{ contractStatus: { status: 'configured' } }] });
  const snapshot = vi.spyOn(server.pluginBundleManager, 'exportBundle');
  expect(await invoke('diagnose_capabilities')).not.toHaveProperty('capabilities.0.contractStatus');
  expect(snapshot).not.toHaveBeenCalled();
});

it('rejects new grants in a proposed contract before publication', async () => {
  await create();
  for (const permissionsScope of [{ allowedHosts: ['extra.test'] }, { allowNetwork: true },
    { allowFsWrite: true }, { executionTier: 'L3_RELEASE' }]) {
    expect(await heal(replacement, { verifyContract: { ...verifyContract, permissionsScope } }))
      .toMatchObject({ ok: false, error: expect.stringContaining('permissionsScope') });
    expect(server.store.plugins.versions(pluginId)).toHaveLength(1);
    expect(await invoke(name)).toEqual({ value: 'ready' });
  }
});

it('refuses expansion during rollback even when overwrite is explicit', async () => {
  await server.pluginBundleManager.publishDraft('create', { pluginId, name, sourceCode, tier: 'L3_RELEASE',
    permissions: { netHttpsHosts: ['extra.test'] } });
  await server.pluginBundleManager.publishDraft('update', { pluginId, sourceCode: replacement, tier: 'L1_FRAGMENT' });
  expect(await invoke('heal_capability', { action: 'rollback', pluginId, forceOverwriteUserEdit: true }))
    .toMatchObject({ ok: false, error: expect.stringContaining('permissionsScope') });
  expect(await invoke(name)).toEqual({ value: 'ready again' });
});

it('preserves manual file changes and only supersedes the edited entry with explicit consent', async () => {
  await create();
  const { rec } = await server.pluginBundleManager.checkedBundle(pluginId);
  const file = join(rec.sourceDir, rec.toolSources[0].spec.entry);
  const manual = sourceCode.replace('ready', 'custom');
  await writeFile(file, manual);
  expect(await heal(replacement)).toMatchObject({ ok: false, status: 'user_modified_preserved',
    liveDigest: expect.any(String), publishedDigest: expect.any(String) });
  expect(await readFile(file, 'utf8')).toBe(manual);
  expect(await heal(replacement, { forceOverwriteUserEdit: true, verifyContract })).toMatchObject({ ok: true });
  expect(await invoke(name)).toEqual({ value: 'ready again' });
  await restart();
  expect(await invoke(name)).toEqual({ value: 'ready again' });
});

it('retains the AI authoring baseline and requires a rejection case before the first repair', async () => {
  const { tool, sampleOutput } = await server.toolManager.createTool({ name, description: name, sampleInput: {}, sourceCode });
  await server.runtimeHooks.emit('afterToolCall', { runId: 'author', sessionId: 'session', stepIndex: 1,
    workspaceDir: root, toolCall: { id: 'author', name: 'create_tool', arguments: { name } },
    durationMs: 1, ok: true, output: { ok: true, id: tool.id, version: tool.version, sampleOutput } });
  expect(await invoke('diagnose_capabilities', { toolName: name })).toMatchObject({
    capabilities: [{ contractStatus: { status: 'needs_negative_case' } }] });
  expect(await heal(replacement)).toMatchObject({ ok: false, error: expect.stringContaining('negativeCase') });
  expect(await invoke(name)).toEqual({ value: 'ready' });
  expect(await heal(replacement, { verifyContract })).toMatchObject({ ok: true });
  await restart();
  expect(await heal('() => ({value:"ready"})')).toMatchObject({
    ok: false, error: expect.stringContaining('negativeCase.expectOk') });
  expect(await invoke(name)).toEqual({ value: 'ready again' });
});

it('protects workshop changes made after AI publication', async () => {
  const { tool } = await server.toolManager.createTool({ name, description: name, sampleInput: {}, sourceCode });
  expect(await heal(replacement, { verifyContract })).toMatchObject({ ok: true });
  await server.toolManager.updateTool(tool.id, { sourceCode: sourceCode.replace('ready', 'manual') });
  expect(await heal(sourceCode)).toMatchObject({ status: 'user_modified_preserved' });
  expect(await invoke(name)).toEqual({ value: 'manual' });
});

it('attributes one outcome per delivery, suspends after recurrence and restores through the card API', async () => {
  const now = new Date().toISOString();
  const id = 'test_card';
  const command = 'npm test --bad';
  const correction = 'npm test';
  server.store.evolution.saveVerifiedCard({ id, workspaceHash: resolveProjectIdentity(root).projectId,
    toolName: 'run_command', commandPrefix: command, errorPattern: 'bad flag', failureClass: 'execution_error',
    recommendedFix: correction, avoidAction: 'bad flag', confidence: 1, hits: 0, falsePositives: 0, confirmations: 2,
    status: 'active', createdAt: now, updatedAt: now });
  const counts = () => immunityEvidence(server.store, id);
  async function attempt(runId: string, error?: string) {
    const ctx = { runId, workspaceDir: root, sessionId: 'session', stepIndex: 1 };
    const hooks = server.runtimeHooks;
    const toolCall = { id: runId, name: 'run_command', arguments: { command } };
    await hooks.runBeforeToolCall({ ...ctx, toolCall });
    const messages: ChatMessage[] = [];
    await hooks.emit('beforeModelRequest', { ...ctx, messages, tools: [] });
    const event = { ...ctx, toolCall: { ...toolCall, arguments: { command: correction } },
      durationMs: 1, ok: !error, error };
    await hooks.emit('afterToolCall', event);
    await hooks.emit('afterToolCall', event);
    return messages;
  }
  expect(await attempt('success')).toHaveLength(1);
  expect(await attempt('repeat', 'bad flag')).toHaveLength(1);
  expect(counts()).toMatchObject({ injectedCount: 2, helpedCount: 1, counterexampleCount: 1,
    lastCounterexample: { reason: 'same_signature' } });
  await restart();
  expect(await attempt('wrong', 'wrong domain token=private')).toHaveLength(1);
  expect(counts()).toMatchObject({ injectedCount: 3, helpedCount: 1, counterexampleCount: 2,
    lastCounterexample: { reason: 'mismatch', runId: 'wrong' } });
  expect(JSON.stringify(counts())).not.toContain('private');
  expect(server.store.evolution.getImmunityCard(id)?.status).toBe('deprecated');
  expect(server.store.evolution.activity().decisions[0]).toMatchObject({ reason: expect.stringContaining('mismatch') });
  expect(await attempt('excluded')).toHaveLength(0);
  const response = await server.app.request('/api/v2/immunity/' + id, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
  expect(response.status).toBe(200);
  expect(await attempt('restored')).toHaveLength(1);
  expect(counts()).toMatchObject({ injectedCount: 1, helpedCount: 1, counterexampleCount: 0 });
  expect(shouldSuspendImmunity({ injectedCount: 4, helpedCount: 2, counterexampleCount: 2 })).toBe(false);
});
