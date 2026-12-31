import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { discoverVerificationCommands, runConsumerAcceptanceChecks, runVerificationGate } from '../src/index.js';

let root: string;
let workspaceDir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'verification discovery-'));
  workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function put(name: string, body = '') {
  return writeFile(join(workspaceDir, name), body);
}

function manifest(scripts: Record<string, unknown>) {
  return put('package.json', JSON.stringify({ scripts }));
}

async function commands(files?: string[]) {
  return (await discoverVerificationCommands(workspaceDir, files)).map(item => item.command);
}

it('orders pnpm checks by feedback and returns only manifest evidence', async () => {
  await manifest({ build: 'vite build', test: 'vitest run', typecheck: 'tsc --noEmit' });
  await put('pnpm-lock.yaml');
  await put('yarn.lock');
  const results = await discoverVerificationCommands(workspaceDir, ['src/main.ts']);
  expect(results.map(item => [item.kind, item.command])).toEqual([
    ['typecheck', 'pnpm run typecheck'], ['test', 'pnpm test'], ['build', 'pnpm run build'],
  ]);
  for (const item of results) {
    expect(item).toMatchObject({ sourceFile: 'package.json', safeReadOnly: true, reason: expect.stringMatching(/\S/) });
  }
});

it.each([
  ['', 'npm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'],
])('selects the package manager from "%s"', async (lock, manager) => {
  if (lock) await put(lock);
  await manifest({ check: 'tsc --noEmit', lint: 'eslint .', test: 'jest' });
  expect(await commands()).toEqual([manager + ' run check', manager + ' run lint',
    manager === 'bun' ? 'bun run test' : manager + ' test']);
});

it.each([
  'echo "Error: no test specified" && exit 1', 'rm -rf / && npm publish', 'rm -rf dist',
  'npm publish', 'npm run deploy', 'jest && CURL.exe example.org', 'wget example.org',
  'git  push origin main', 'eslint --fix .', 'git reset --hard', 'npm install && jest',
  'node -e "require(\'fs\').unlinkSync(\'file\')"', '  ', null, 42,
])('excludes unsafe or invalid scripts (%s) without suppressing independent checks', async test => {
  await manifest({ test, typecheck: 'tsc --noEmit' });
  expect(await commands()).toEqual(['npm run typecheck']);
});

it('screens both implicit lifecycle hooks', async () => {
  await manifest({ pretest: 'curl example.org', test: 'jest', build: 'tsc', postbuild: 'git push' });
  expect(await commands()).toEqual([]);
});

it('filters mixed workspaces by source changes and preserves global priority', async () => {
  await manifest({ build: 'vite build', test: 'jest' });
  await put('pyproject.toml', '[tool.pytest.ini_options]\r\naddopts = "-q"');
  await put('Cargo.toml');
  await put('go.mod');
  expect(await commands(['README.md', 'notes.txt'])).toEqual([]);
  expect(await commands([])).toEqual([]);
  expect(await commands(['app.py'])).toEqual(['pytest']);
  expect(await commands(['src/lib.rs'])).toEqual(['cargo check', 'cargo test']);
  expect(await commands(['main.go'])).toEqual(['go vet ./...', 'go test ./...']);
  expect(await commands(['main.tsx', 'README.md'])).toEqual(['npm test', 'npm run build']);
  expect(await commands()).toEqual([
    'cargo check', 'go vet ./...', 'npm test', 'pytest', 'cargo test', 'go test ./...', 'npm run build',
  ]);
});

it.each([
  ['mypy.ini', 'mypy', 'typecheck', '[tool.mypy]'],
  ['.mypy.ini', 'mypy', 'typecheck', '[tool.mypy]'],
  ['ruff.toml', 'ruff check', 'lint', '[tool.ruff]'],
  ['.ruff.toml', 'ruff check', 'lint', '[tool.ruff]'],
])('prefers %s even when pyproject.toml also configures the tool', async (sourceFile, command, kind, header) => {
  await put(sourceFile);
  const expected = [expect.objectContaining({ sourceFile, command, kind, safeReadOnly: true })];
  expect(await discoverVerificationCommands(workspaceDir, [sourceFile])).toEqual(expected);
  await put('pyproject.toml', header);
  expect(await discoverVerificationCommands(workspaceDir, ['app.pyi'])).toEqual(expected);
});

it('orders Python checks from a shared pyproject.toml by kind', async () => {
  await put('pyproject.toml', '[tool.pytest]\n[tool.ruff]\n[tool.mypy]');
  const results = await discoverVerificationCommands(workspaceDir, ['pyproject.toml']);
  expect(results.map(item => [item.kind, item.command, item.sourceFile])).toEqual([
    ['typecheck', 'mypy', 'pyproject.toml'],
    ['lint', 'ruff check', 'pyproject.toml'],
    ['test', 'pytest', 'pyproject.toml'],
  ]);
});

it('matches nested Python tool headers and ignores commented headers', async () => {
  await put('pyproject.toml', '# [tool.mypy]\n  # [tool.ruff]');
  expect(await commands(['app.py'])).toEqual([]);
  await put('pyproject.toml', '  [tool.mypy.overrides] # settings\r\n\t[tool.ruff.lint] # rules');
  expect(await commands(['app.py'])).toEqual(['mypy', 'ruff check']);
});

it('ignores external mypy and Ruff config links while retaining local checks', async () => {
  await put('pytest.ini');
  for (const name of ['mypy.ini', 'ruff.toml']) {
    const target = join(root, name);
    const link = join(workspaceDir, name);
    await writeFile(target, '');
    try {
      await symlink(target, link, 'file');
    } catch (error) {
      // Windows may require elevated privileges for file links. Junctions remain available.
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      await mkdir(target + '.dir');
      await symlink(target + '.dir', link, 'junction');
    }
  }
  expect(await commands(['app.py'])).toEqual(['pytest']);
});

it('requires pytest configuration and prefers pytest.ini without duplication', async () => {
  await put('pyproject.toml', '[project]\n# [tool.pytest.ini_options]');
  expect(await commands()).toEqual([]);
  await put('pytest.ini');
  await put('pyproject.toml', '[tool.pytest]');
  expect(await discoverVerificationCommands(workspaceDir)).toEqual([
    expect.objectContaining({ command: 'pytest', sourceFile: 'pytest.ini' }),
  ]);
});

it('ignores malformed and nonregular manifests independently', async () => {
  await put('package.json', '{');
  await mkdir(join(workspaceDir, 'pytest.ini'));
  await put('go.mod');
  expect(await commands()).toEqual(['go vet ./...', 'go test ./...']);
});

it('ignores external links and resolves a workspace directory alias', async () => {
  const alias = join(root, 'alias');
  await symlink(workspaceDir, alias, 'junction');
  await put('go.mod');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(workspaceDir, 'Cargo.toml'), 'junction');
  if (process.platform !== 'win32') {
    const file = join(outside, 'package.json');
    await writeFile(file, JSON.stringify({ scripts: { test: 'jest' } }));
    await symlink(file, join(workspaceDir, 'package.json'));
  }
  expect(await discoverVerificationCommands(alias)).toEqual([
    { command: 'go vet ./...', kind: 'lint', sourceFile: 'go.mod', reason: 'Run Go static analysis', safeReadOnly: true },
    expect.objectContaining({ command: 'go test ./...', kind: 'test' }),
  ]);
});

it('exposes suggestions through the gate without executing or crediting scripts', async () => {
  await put('main.ts');
  await manifest({ test: 'node test.cjs' });
  await put('test.cjs', 'require("fs").writeFileSync("executed", "yes")');
  const before = await readdir(workspaceDir);
  const report = await runVerificationGate({
    workspaceDir, mutatedPaths: ['main.ts'], hasMutations: true, runId: 'r', sessionId: 's', attempt: 1,
  });
  expect(report.deliveryEvidence).toMatchObject({
    honestStatus: 'partially_verified', unverifiedFiles: ['main.ts'],
    suggestedVerificationCommands: [{ command: 'npm test', kind: 'test' }],
  });
  expect(report.checks.map(check => check.kind)).toEqual(['custom']);
  expect(await readdir(workspaceDir)).toEqual(before);
});

it.each([true, false])('omits suggestions when configured command passed=%s', async passed => {
  await put('main.ts');
  await manifest({ test: 'jest' });
  const evidence = await runConsumerAcceptanceChecks({
    workspaceDir, modifiedFiles: ['main.ts'],
    existingVerification: { checks: [{ id: 'c', kind: 'command', name: 'test', passed, summary: 'result', durationMs: 0 }] },
  });
  expect(evidence.honestStatus).toBe(passed ? 'verified' : 'failed');
  expect(evidence).not.toHaveProperty('suggestedVerificationCommands');
});
