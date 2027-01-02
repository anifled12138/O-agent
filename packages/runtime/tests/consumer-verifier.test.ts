import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkspaceFsPlugin, Microkernel } from '@harness/kernel';
import { MockModelClient } from '@harness/provider';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runAgentRuntime, runConsumerAcceptanceChecks, runVerificationGate } from '../src/index.js';

let root: string;
let workspaceDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'consumer-'));
  workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function externalRun(content: string, afterWrite?: (file: string) => void) {
  const kernel = new Microkernel('desktop');
  const file = join(root, 'plugins', '.dev', 'example', 'settings.json');
  try {
    await kernel.mountPlugin(createWorkspaceFsPlugin());
    return await runAgentRuntime({
      kernel, workspaceDir, sessionId: 'delivery', userPrompt: 'write settings', systemPrompt: 'test',
      interactive: true, allowOutsideWorkspace: true, budget: { maxSteps: 5 },
      modelClient: new MockModelClient((_, index) => {
        if (index === 1) afterWrite?.(file);
        return {
          content: index ? 'done' : '',
          toolCalls: index ? [] : [{ id: 'write', name: 'write_file', arguments: { path: file, content } }],
          finishReason: index ? 'stop' : 'tool_calls', model: 'mock', latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
        };
      }),
    });
  } finally { await kernel.shutdown(); }
}

it('accepts only the actual external write and grants no access to subsequent checks', async () => {
  const result = await externalRun('{}');
  expect(result.verification?.deliveryEvidence?.honestStatus).toBe('verified');
  const file = join(root, 'plugins', '.dev', 'example', 'settings.json');
  expect((await runVerificationGate(gate([file]))).status).toBe('failed');
});

it('suspends unchanged delivery failures without discarding the receipt', async () => {
  const result = await externalRun('{}', file => writeFileSync(file, '{"changed":true}'));
  expect(result.verification?.summary).toContain('File digest changed');
  expect(result.run.status).toBe('interrupted');
  expect(result.verification?.attempt).toBe(2);
  expect(result.run.taskState).toMatchObject({ unverifiedModifiedFiles: [expect.any(String)] });
  const resume = async (nodeId: string) => {
    const kernel = new Microkernel(nodeId);
    try {
      return await runAgentRuntime({
        kernel, workspaceDir, sessionId: 'delivery', userPrompt: 'continue', systemPrompt: 'test',
        initialTaskState: structuredClone(result.run.taskState), maxVerificationAttempts: 1,
        modelClient: new MockModelClient(() => ({
          content: 'done', toolCalls: [], finishReason: 'stop', model: 'mock', latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
        })),
      });
    } finally { await kernel.shutdown(); }
  };
  expect((await resume('desktop')).verification?.summary).toContain('File digest changed');
  await writeFile(join(root, 'plugins', '.dev', 'example', 'settings.json'), '{}');
  expect((await resume('other-device')).verification?.status).toBe('failed');
  expect((await resume('desktop')).verification?.status).toBe('passed');
});

function gate(mutatedPaths: string[], deletedFiles: string[] = []) {
  return { runId: 'run', sessionId: 'session', attempt: 1, workspaceDir, mutatedPaths, deletedFiles, hasMutations: true };
}

it('blocks broken JSON despite passing configured checks and reports the native parse error', async () => {
  const broken = '{"key":}';
  await writeFile(join(workspaceDir, 'config.json'), broken);
  const report = await runVerificationGate({
    ...gate(['config.json']),
    specs: [{ id: 'other', kind: 'custom', name: 'other', run: async () => ({ passed: true, summary: 'ok' }) }],
  });
  expect(report.status).toBe('failed');
  const failure = report.deliveryEvidence!.failedAssertions[0];
  expect(failure).toMatchObject({ kind: 'json_valid', target: 'config.json' });
  expect(() => JSON.parse(broken)).toThrow(failure.detail);
  expect(report.summary).toContain('config.json');
  expect(report.summary).toContain(failure.detail);
  expect(await readFile(join(workspaceDir, 'config.json'), 'utf8')).toBe(broken);
});

it('reports missing, non-file, and lingering deleted targets together', async () => {
  await mkdir(join(workspaceDir, 'folder'));
  await writeFile(join(workspaceDir, 'old.json'), 'broken');
  const report = await runVerificationGate(gate(['missing.txt', 'folder', 'old.json'], ['old.json']));
  expect(report.status).toBe('failed');
  expect(report.deliveryEvidence?.honestStatus).toBe('failed');
  expect(report.deliveryEvidence?.failedAssertions).toEqual([
    { kind: 'file_exists', target: 'missing.txt', detail: expect.stringContaining('ENOENT') },
    { kind: 'file_exists', target: 'folder', detail: expect.stringContaining('regular file') },
    { kind: 'file_deleted', target: 'old.json', detail: expect.stringContaining('still exists') },
  ]);
  expect(await readFile(join(workspaceDir, 'old.json'), 'utf8')).toBe('broken');
});

it('requires ENOENT even for deletion-only claims', async () => {
  const input = gate([], ['gone.json']);
  expect((await runVerificationGate(input)).deliveryEvidence?.verifiedAssertions)
    .toEqual([{ kind: 'file_deleted', target: 'gone.json', ok: true }]);
  await writeFile(join(workspaceDir, 'gone.json'), '{}');
  expect((await runVerificationGate(input)).status).toBe('failed');
});

it('reuses a passing verifier result and reads every distinct artifact', async () => {
  await writeFile(join(workspaceDir, 'config.json'), '{"ready":true}');
  await writeFile(join(workspaceDir, 'main.ts'), 'export {}');
  const evidence = await runConsumerAcceptanceChecks({
    workspaceDir, modifiedFiles: ['config.json', 'main.ts', 'main.ts'],
    existingVerification: { checks: [
      { id: 'build', name: 'build', kind: 'command', passed: true, summary: 'passed', durationMs: 1 },
    ] },
  });
  expect(evidence).toEqual({
    honestStatus: 'verified', failedAssertions: [], unverifiedFiles: [],
    verifiedAssertions: [
      { kind: 'command_passed', target: 'build', ok: true },
      { kind: 'file_exists', target: 'config.json', ok: true },
      { kind: 'json_valid', target: 'config.json', ok: true },
      { kind: 'file_exists', target: 'main.ts', ok: true },
    ],
  });
});

it('keeps readable code partial without test/build evidence', async () => {
  await writeFile(join(workspaceDir, 'main.ts'), 'export {}');
  await writeFile(join(workspaceDir, 'notes.txt'), 'notes');
  const report = await runVerificationGate(gate(['main.ts', 'notes.txt']));
  expect(report.status).toBe('passed');
  expect(report.deliveryEvidence).toMatchObject({
    honestStatus: 'partially_verified', unverifiedFiles: ['main.ts'], failedAssertions: [],
  });
});

it('keeps expected digest mismatches blocking', async () => {
  await writeFile(join(workspaceDir, 'changed.txt'), 'changed');
  const report = await runVerificationGate({
    ...gate(['changed.txt']), expectedDigests: new Map([['changed.txt', 'sha256:stale']]),
  });
  expect(report.status).toBe('failed');
  expect(report.summary).toContain('changed.txt');
});

it('never promotes code to verified based on a failed command', async () => {
  await writeFile(join(workspaceDir, 'main.ts'), 'export {}');
  const evidence = await runConsumerAcceptanceChecks({
    workspaceDir, modifiedFiles: ['main.ts'],
    existingVerification: { checks: [
      { id: 'build', name: 'build', kind: 'command', passed: false, summary: 'exit=1', durationMs: 1 },
    ] },
  });
  expect(evidence).toMatchObject({
    honestStatus: 'failed', unverifiedFiles: ['main.ts'],
    failedAssertions: [{ target: 'build', detail: 'exit=1' }],
  });
});

it('retains untested source in runtime task state after the gate passes', async () => {
  const kernel = new Microkernel('partial');
  try {
    await kernel.mountPlugin(createWorkspaceFsPlugin());
    const result = await runAgentRuntime({
      kernel, workspaceDir, sessionId: 'partial', userPrompt: 'Write main.ts', systemPrompt: 'test',
      budget: { maxSteps: 2 },
      modelClient: new MockModelClient((_request, index) => ({
        content: index ? 'written' : '',
        toolCalls: index ? [] : [{ id: 'write', name: 'write_file',
          arguments: { path: 'main.ts', content: 'export {}' } }],
        finishReason: index ? 'stop' : 'tool_calls', model: 'mock', latencyMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
      })),
    });
    expect(result.verification?.deliveryEvidence?.honestStatus).toBe('partially_verified');
    expect(result.run.taskState).toMatchObject({ verifiedModifiedFiles: [], unverifiedModifiedFiles: ['main.ts'] });
  } finally {
    await kernel.shutdown();
  }
});

it('rejects traversal before JSON parsing and never credits an outside deletion', async () => {
  await writeFile(join(root, 'outside.json'), 'not JSON');
  const report = await runVerificationGate(gate(['../outside.json'], ['../missing.json']));
  expect(report.deliveryEvidence?.verifiedAssertions).toEqual([]);
  expect(report.deliveryEvidence?.failedAssertions).toEqual([
    { kind: 'file_exists', target: '../outside.json', detail: expect.stringContaining('traversal') },
    { kind: 'file_deleted', target: '../missing.json', detail: expect.stringContaining('traversal') },
  ]);
});

it('rejects symlink escapes even with a missing tail', async () => {
  const outside = join(root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'file.json'), '{}');
  await symlink(outside, join(workspaceDir, 'link'), 'junction');
  const report = await runVerificationGate(gate(['link/file.json'], ['link/gone.txt']));
  expect(report.deliveryEvidence?.failedAssertions.map(a => a.target)).toEqual(['link/file.json', 'link/gone.txt']);
});

it('feeds JSON failures back to the model and verifies the repaired disk contents before completion', async () => {
  const kernel = new Microkernel('consumer');
  const statuses: string[] = [];
  let feedback = '';
  try {
    await kernel.mountPlugin(createWorkspaceFsPlugin());
    const result = await runAgentRuntime({
      kernel, workspaceDir, sessionId: 'repair', userPrompt: 'Write config.json', systemPrompt: 'test',
      budget: { maxSteps: 4 },
      emit(event) {
        if (event.type === 'verification_completed') statuses.push(event.report.deliveryEvidence!.honestStatus);
      },
      modelClient: new MockModelClient((request, index) => {
        if (index === 2) feedback = request.messages.at(-1)!.content;
        const write = index === 0 || index === 2;
        return {
          content: write ? '' : 'done',
          toolCalls: write ? [{ id: 'write' + index, name: 'write_file',
            arguments: { path: 'config.json', content: index === 0 ? '{' : '{"fixed":true}' } }] : [],
          finishReason: write ? 'tool_calls' : 'stop', model: 'mock', latencyMs: 1,
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedPromptTokens: 0 },
        };
      }),
    });
    expect(feedback).toContain('json_valid: config.json');
    expect(statuses).toEqual(['failed', 'verified']);
    expect(result.run.status).toBe('completed');
    expect(result.verification?.attempt).toBe(2);
    expect(JSON.parse(await readFile(join(workspaceDir, 'config.json'), 'utf8'))).toEqual({ fixed: true });
  } finally {
    await kernel.shutdown();
  }
});
