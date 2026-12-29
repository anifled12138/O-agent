import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MockModelClient } from '@harness/provider';
import type { RuntimeStrategyRegistryPort } from '@harness/runtime';
import { runRealAgentTurn } from '../src/agent-runner.js';
import { HarnessServerApp } from '../src/app.js';
import { detectCodexBinary } from '../src/plugins/worker-codex-cli.js';
import type { ChatSession } from '../src/store.js';

const plugin = 'core:worker-codex-cli';
const tool = 'delegate_codex_worker';
const strategy = 'external-codex-cli';
const stub = `
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  const report = args[args.indexOf('-o') + 1];
  assert(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.deepEqual(args, ['exec', '-m', 'stub-model', '-c', 'model_reasoning_effort="high"',
    '-s', 'workspace-write', '-C', process.cwd(), '-o', report, '-']);
  assert(path.isAbsolute(report));
  assert(fs.statSync('.git').isFile(), 'expected linked worktree');
  const task = fs.readFileSync(0, 'utf8');
  fs.writeFileSync('tracked.txt', task + '\\n');
  fs.writeFileSync(report, 'stub report');
  if (task === 'fail-cli') process.exitCode = 7;
`;

let root: string;
let workspaceDir: string;
let server: HarnessServerApp;
let session: ChatSession;

async function start() {
  server = new HarnessServerApp({
    dataDir: path.join(root, 'data'), runtimeId: 'local', runtimeName: 'test',
    runtimeKind: 'local', masterSecret: 'test-only',
  });
  await server.init();
}

async function git(...args: string[]) {
  return (await promisify(execFile)('git', args, { cwd: workspaceDir, windowsHide: true })).stdout.trim();
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codex worker-')));
  const binary = path.join(root, 'stub cli.cjs');
  await fs.writeFile(binary, stub);
  vi.stubEnv('O_AGENT_CODEX_BIN', binary);
  vi.stubEnv('O_AGENT_CODEX_MODEL', 'stub-model');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'empty.gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  workspaceDir = path.join(root, 'main');
  await start();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await server.shutdown();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function prepareWorkspace() {
  await server.pluginCenter.togglePlugin(plugin, true);
  const response = await server.app.request('/api/v2/sessions', {
    method: 'POST', body: JSON.stringify({ workspaceDir, permissionProfile: 'full_auto' }),
  });
  session = (await response.json() as { session: ChatSession }).session;
  await git('init', '-q');
  await fs.writeFile(path.join(workspaceDir, 'tracked.txt'), 'original\n');
  await git('add', 'tracked.txt');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
}

async function invoke(task: string, verifyCommands: string[], keepWorktree = true) {
  const lease = server.kernel.acquireLease();
  try {
    const result = await lease.invoke(tool, { task, verifyCommands, keepWorktree }, {
      sessionId: session.id, workspaceDir, taskId: 'test', toolCallId: 'call', nodeId: 'node', runtimeId: 'local',
    });
    return result.output;
  } finally {
    await lease.release();
  }
}

it('prefers the override, then Windows app versions, then PATH without launching a real CLI', async () => {
  const fromPath = path.join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
  await fs.writeFile(fromPath, '', { mode: 0o755 });
  vi.stubEnv('PATH', root);
  vi.stubEnv('LOCALAPPDATA', root);
  const bin = path.join(root, 'OpenAI', 'Codex', 'bin');
  for (const version of ['2', '10']) {
    await fs.mkdir(path.join(bin, version), { recursive: true });
    await fs.writeFile(path.join(bin, version, 'codex.exe'), '');
  }
  expect(await detectCodexBinary()).toBe(path.join(root, 'stub cli.cjs'));
  vi.stubEnv('O_AGENT_CODEX_BIN', undefined);
  if (process.platform === 'win32') {
    expect(await detectCodexBinary()).toBe(path.join(bin, '10', 'codex.exe'));
    vi.stubEnv('LOCALAPPDATA', undefined);
  }
  expect(await detectCodexBinary()).toBe(fromPath);
});

it('mounts and removes both entry points together and restores the preference on restart', async () => {
  function check(enabled: boolean) {
    expect(server.pluginCenter.listPlugins().find(p => p.id === plugin)).toMatchObject({ enabled, tools: [tool] });
    expect(server.kernel.listActiveCapabilities().some(c => c.name === tool)).toBe(enabled);
    const registry = server.kernel.services.require<RuntimeStrategyRegistryPort>('runtime.registry');
    expect(!!registry.get(strategy)).toBe(enabled);
  }
  check(false);
  await server.pluginCenter.togglePlugin(plugin, true);
  check(true);
  await server.shutdown();
  await start();
  check(true);
  await server.pluginCenter.togglePlugin(plugin, false);
  check(false);
});

it('passes the task on stdin and reviews the final Git diff independently of the report', async () => {
  await prepareWorkspace();
  const baseSha = await git('rev-parse', 'HEAD');
  const task = '修改文件 & echo "literal"\n第二行';
  const copy = `node -e "require('fs').copyFileSync('tracked.txt', 'verified.txt')"`;
  const result = await invoke(task, [copy]);
  expect(result).toMatchObject({
    ok: true, status: 'completed', kept: true, baseSha, codexExitCode: 0, report: 'stub report',
    checks: [{ command: copy, exitCode: 0 }], diffTruncated: false,
  });
  const dir = String(result.worktreePath);
  expect(dir).not.toBe(workspaceDir);
  expect(server.store.git.find(dir)).toMatchObject({ workspaceDir, baseSha, branch: result.branchName });
  expect(await fs.readFile(path.join(dir, 'verified.txt'), 'utf8')).toBe(task + '\n');
  expect(result.changedFiles).toEqual(['tracked.txt', 'verified.txt']);
  expect(result.diff).toContain('-original');
  expect(result.diff).toContain('+修改文件 & echo "literal"\n+第二行');
  expect(await git('status', '--porcelain')).toBe('');
  expect(await git('rev-parse', 'HEAD')).toBe(baseSha);
  expect(await fs.readFile(path.join(workspaceDir, 'tracked.txt'), 'utf8')).toBe('original\n');
});

it.each([
  { task: 'fail-cli', cli: 7, check: 0 },
  { task: 'fail-verification', cli: 0, check: 9 },
])('rejects $task despite a valid report and cleans up the discarded tree', async ({ task, cli, check }) => {
  await prepareWorkspace();
  const result = await invoke(task, [`node -e "process.exit(${check})"`, 'node --version'], false);
  expect(result).toMatchObject({
    ok: false, status: 'failed', kept: false, report: 'stub report', codexExitCode: cli,
    checks: [{ exitCode: check }, { exitCode: 0 }], changedFiles: ['tracked.txt'],
  });
  expect(result.error).toContain('exitCode=' + (cli || check));
  await expect(fs.stat(String(result.worktreePath))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(server.store.git.all(workspaceDir)).toEqual([]);
  expect(await git('worktree', 'list', '--porcelain')).not.toContain('o-agent/');
  expect(await git('status', '--porcelain')).toBe('');
});

it('dispatches a standalone runtime turn and persists its report and run', async () => {
  await prepareWorkspace();
  const result = await runRealAgentTurn({
    session, kernel: server.kernel, store: server.store, bootstrap: server.bootstrap,
    approvalBroker: server.approvalBroker, runtimeStrategyId: strategy, userContent: 'runtime task',
    modelClient: new MockModelClient(() => { throw Error('Unexpected host model request'); }),
    signal: AbortSignal.timeout(20000), emit: () => {},
  });
  expect(result).toMatchObject({ runtimeStrategyId: strategy, run: { status: 'completed' } });
  expect(result.content).toContain('stub report');
  expect(result.content).toContain('+runtime task');
  const trees = server.store.git.all(workspaceDir);
  expect(trees).toHaveLength(1);
  expect(await fs.readFile(path.join(trees[0].path, 'tracked.txt'), 'utf8')).toBe('runtime task\n');
  await server.shutdown();
  await start();
  expect(server.store.runtime.getRun(result.run!.id)).toMatchObject({
    finalMessageId: result.id, generation: { runtimeStrategyId: strategy }, status: 'completed',
  });
  expect(server.store.listMessages(session.id).at(-1)).toMatchObject({ id: result.id, content: result.content });
});
