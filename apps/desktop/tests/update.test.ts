import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';

const {
  newer,
  download,
  verifyUpdateBundle,
  checkOfflineUpdate,
  classifyUpdate,
  stageHotRuntimeUpdate,
  readActiveRuntimePointer,
  writeActiveRuntimePointer,
  clearOrRollbackRuntimePointer,
  buildSilentWindowsReinstallArgs,
} = createRequire(import.meta.url)('../update.cjs');

it('compares stable versions numerically and rejects corrupt installer payloads', async () => {
  expect(newer('2.10.0', '2.9.9')).toBe(true);
  expect(newer('2.0.0', '2.0.0')).toBe(false);
  expect(newer('1.9.9', '2.0.0')).toBe(false);
  expect(() => newer('2.x.0', '2.0.0')).toThrow();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-update-'));
  try {
    const digest = createHash('sha256').update('fixture').digest('hex');
    await expect(download(new Response('bad'), path.join(dir, 'bad'), digest)).rejects.toThrow();
    const file = path.join(dir, 'ok');
    await download(new Response('fixture'), file, digest);
    expect(await readFile(file, 'utf8')).toBe('fixture');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('verifies offline installer bytes and strictly increasing stable versions', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-offline-'));
  try {
    const file = path.join(dir, 'setup.exe');
    const bytes = Buffer.from([0, 255, 127, 3]);
    await writeFile(file, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
    const manifest = { version: '2.10.0', sha256 };
    await expect(verifyUpdateBundle(file, manifest, '2.9.9')).resolves.toBe('2.10.0');
    for (const version of ['2.9.9', '1.9.9', '2.10.0-beta', '02.11.0', 'invalid']) {
      await expect(verifyUpdateBundle(file, { ...manifest, version }, '2.9.9')).rejects.toThrow();
    }
    await expect(verifyUpdateBundle(file, { ...manifest, sha256: 'abc' }, '2.9.9')).rejects.toThrow();
    await writeFile(path.join(dir, 'windows-update.json'), JSON.stringify(manifest));
    const notices: string[] = [];
    const dialog = {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
      showMessageBox: ({ message }: { message: string }) => notices.push(message),
    };
    const app = { getVersion: () => '2.9.9' };
    await checkOfflineUpdate(app, dialog);
    expect(notices[0]).toContain('2.10.0');
    await writeFile(file, 'tampered');
    await expect(checkOfflineUpdate(app, dialog)).rejects.toThrow(/SHA-256/);
    expect(notices).toHaveLength(1);
    expect(await readFile(file, 'utf8')).toBe('tampered');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('classifies minor updates as hot-runtime and incompatible shell updates as major-installer', () => {
  const validSha = 'a'.repeat(64);
  const manifest = {
    version: '2.0.5',
    minShellVersion: '2.0.0',
    sha256: validSha,
    runtimeBundle: {
      file: 'o-agent-runtime-bundle.zip',
      version: '2.0.5',
      sha256: validSha,
      minShellVersion: '2.0.0',
    },
  };
  expect(classifyUpdate(manifest, '2.0.5', '2.0.0')).toEqual({ kind: 'none' });
  expect(classifyUpdate(manifest, '2.0.4', '2.0.0')).toMatchObject({
    kind: 'hot-runtime',
    version: '2.0.5',
    file: 'o-agent-runtime-bundle.zip',
  });
  expect(
    classifyUpdate(
      { ...manifest, version: '3.0.0', minShellVersion: '3.0.0', runtimeBundle: { ...manifest.runtimeBundle, version: '3.0.0', minShellVersion: '3.0.0' } },
      '2.0.5',
      '2.0.0',
    ),
  ).toMatchObject({
    kind: 'major-installer',
    version: '3.0.0',
    file: 'O-Agent-Setup-x64.exe',
  });
});

it('stages, verifies, activates, and rolls back a hot runtime bundle cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'o-agent-hot-test-'));
  const userDataDir = path.join(root, 'userData');
  const tempDir = path.join(root, 'tmp');
  const srcV1 = path.join(root, 'src-v1');
  const srcV2 = path.join(root, 'src-v2');
  await mkdir(path.join(srcV1, 'apps', 'server', 'dist'), { recursive: true });
  await mkdir(path.join(srcV1, 'apps', 'web', 'dist'), { recursive: true });
  await mkdir(path.join(srcV2, 'apps', 'server', 'dist'), { recursive: true });
  await mkdir(path.join(srcV2, 'apps', 'web', 'dist'), { recursive: true });
  await mkdir(tempDir, { recursive: true });

  try {
    await writeFile(path.join(srcV1, 'apps', 'server', 'dist', 'index.js'), 'console.log("v1");');
    await writeFile(path.join(srcV1, 'apps', 'web', 'dist', 'index.html'), '<h1>v1</h1>');
    await writeFile(path.join(srcV2, 'apps', 'server', 'dist', 'index.js'), 'console.log("v2");');
    await writeFile(path.join(srcV2, 'apps', 'web', 'dist', 'index.html'), '<h1>v2</h1>');

    // Create zip archive of v2 runtime bundle
    const archivePath = path.join(root, 'o-agent-runtime-bundle.zip');
    const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
    execFileSync(tarCmd, ['-a', '-cf', archivePath, 'apps'], { cwd: srcV2 });
    const archiveBytes = await readFile(archivePath);
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');

    // Activate v1 first
    await writeActiveRuntimePointer(userDataDir, { version: '2.0.1', runtimeDir: srcV1 });
    expect(readActiveRuntimePointer(userDataDir)?.version).toBe('2.0.1');

    // Stage v2 via mocked fetch
    const staged = await stageHotRuntimeUpdate({
      userDataDir,
      tempDir,
      releaseBaseUrl: 'https://example.invalid/releases/',
      plan: { kind: 'hot-runtime', version: '2.0.2', file: 'o-agent-runtime-bundle.zip', sha256, commit: 'abc123' },
      fetchImpl: async () => new Response(new Uint8Array(archiveBytes), { status: 200 }),
    });
    expect(staged.version).toBe('2.0.2');
    expect(await readFile(path.join(staged.runtimeDir, 'apps', 'web', 'dist', 'index.html'), 'utf8')).toBe('<h1>v2</h1>');

    // Flip pointer to v2 with v1 as rollback target, then test rollback
    await writeActiveRuntimePointer(userDataDir, {
      version: '2.0.2',
      runtimeDir: staged.runtimeDir,
      previousVersion: '2.0.1',
      previousRuntimeDir: srcV1,
    });
    expect(readActiveRuntimePointer(userDataDir)?.version).toBe('2.0.2');

    const rolled = await clearOrRollbackRuntimePointer(userDataDir);
    expect(rolled?.version).toBe('2.0.1');
    expect(readActiveRuntimePointer(userDataDir)?.runtimeDir).toBe(srcV1);

    // Verify silent Windows major-reinstall helper args
    const args = buildSilentWindowsReinstallArgs({
      setupExePath: 'C:\\Temp\\O-Agent-Setup-x64.exe',
      currentPid: 12345,
      relaunchExePath: 'C:\\Program Files\\O-Agent\\O-Agent.exe',
    });
    const script = args[args.length - 1];
    expect(script).toContain('Wait-Process -Id 12345');
    expect(script).toContain("'/S'");
    expect(script).toContain('O-Agent.exe');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
