import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, readFile, writeFile, symlink, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';

const {
  checkForUpdate,
  writeUpdateJson,
  createUpdateScheduler,
  newer,
  download,
  verifyUpdateBundle,
  checkOfflineUpdate,
  classifyUpdate,
  stageHotRuntimeUpdate,
  readActiveRuntimePointer,
  writeActiveRuntimePointer,
  clearOrRollbackRuntimePointer,
  pruneOldRuntimeBundles,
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

it('clears malformed rollback metadata and falls back to the packaged runtime', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-pointer-'));
  const file = path.join(dir, 'active-runtime.json');
  try {
    for (const body of ['{', 'null', '{"previousRuntimeDir":42}', '{"previousRuntimeDir":"relative"}']) {
      await writeFile(file, body);
      expect(readActiveRuntimePointer(dir)).toBeNull();
      expect(await clearOrRollbackRuntimePointer(dir)).toBeNull();
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps the last usable runtime when a staged or active bundle disappears', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-fallback-'));
  const previous = path.join(dir, 'runtime-bundles', 'previous');
  const current = path.join(dir, 'runtime-bundles', 'current');
  try {
    for (const file of ['apps/server/dist/index.js', 'apps/web/dist/index.html']) {
      await mkdir(path.dirname(path.join(previous, file)), { recursive: true });
      await writeFile(path.join(previous, file), 'previous');
    }
    const old = { version: '2.0.1', runtimeDir: previous };
    const next = { version: '2.0.2', runtimeDir: current, previousRuntimeDir: previous, previousVersion: old.version };
    await writeActiveRuntimePointer(dir, old);
    await expect(writeActiveRuntimePointer(dir, next)).rejects.toThrow(/缺少/);
    expect(readActiveRuntimePointer(dir)).toEqual(old);
    await clearOrRollbackRuntimePointer(dir, current);
    expect(readActiveRuntimePointer(dir)).toEqual(old);

    const applyHotRuntime = vi.fn();
    await expect(checkForUpdate({
      app: { getVersion: () => '2.0.0', getPath: () => dir },
      getActiveRuntimeVersion: () => old.version,
      deferredHotStaged: next, idle: async () => true, applyHotRuntime,
      fetchImpl: async () => Response.json({ version: old.version }),
    })).resolves.toMatchObject({ updated: false });
    expect(applyHotRuntime).not.toHaveBeenCalled();

    await writeUpdateJson(path.join(dir, 'active-runtime.json'), next);
    expect(readActiveRuntimePointer(dir)).toMatchObject(old);
    await clearOrRollbackRuntimePointer(dir, previous);
    expect(readActiveRuntimePointer(dir)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('prunes stale bundles after the previous runtime was removed externally', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-prune-'));
  const root = path.join(dir, 'runtime-bundles');
  const active = path.join(root, 'active');
  const previous = path.join(root, 'previous');
  const stale = path.join(root, 'stale');
  try {
    await mkdir(active, { recursive: true });
    await mkdir(previous);
    await mkdir(stale);
    await rm(previous, { recursive: true });

    await pruneOldRuntimeBundles(dir, [active, previous]);
    expect((await stat(active)).isDirectory()).toBe(true);
    await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps a bundle by Windows case variant or canonical alias and skips external links', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-prune-'));
  const root = path.join(dir, 'runtime-bundles');
  const active = path.join(root, 'Active');
  const stale = path.join(root, 'stale');
  const outside = path.join(dir, 'outside');
  const link = path.join(root, 'external');
  try {
    await mkdir(active, { recursive: true });
    await mkdir(stale);
    await mkdir(outside);
    await writeFile(path.join(outside, 'marker'), 'untouched');
    await symlink(outside, link, 'junction');
    const alias = process.platform === 'win32' ? path.join(root, 'ACTIVE') : path.join(dir, 'alias');
    if (process.platform !== 'win32') await symlink(active, alias, 'dir');

    await pruneOldRuntimeBundles(dir, [alias]);
    expect((await stat(active)).isDirectory()).toBe(true);
    await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(link, 'marker'), 'utf8')).toBe('untouched');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('stages, verifies, activates, and rolls back a hot runtime bundle cleanly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'o-agent-hot-test-'));
  const userDataDir = path.join(root, 'userData');
  const tempDir = path.join(root, 'tmp');
  const srcV1 = path.join(userDataDir, 'runtime-bundles', 'src-v1');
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

    await expect(checkForUpdate({
      app: { getVersion: () => '2.0.1', getPath: () => userDataDir },
      getActiveRuntimeVersion: () => '2.0.1',
      deferredHotStaged: staged, idle: async () => true, applyHotRuntime: async () => false,
      fetchImpl: async () => { throw Error('unexpected download'); },
    })).rejects.toThrow(/未生效/);
    expect(readActiveRuntimePointer(userDataDir)?.runtimeDir).toBe(srcV1);

    let activeVersion = '2.0.1';
    await expect(checkForUpdate({
      app: { getVersion: () => '2.0.1', getPath: () => userDataDir },
      deferredHotStaged: staged, idle: async () => true,
      getActiveRuntimeVersion: () => activeVersion,
      applyHotRuntime: async () => {
        activeVersion = readActiveRuntimePointer(userDataDir).version;
        return true;
      },
      fetchImpl: async () => { throw Error('unexpected download'); },
    })).resolves.toMatchObject({ updated: true, kind: 'hot-runtime' });
    expect(activeVersion).toBe('2.0.2');
    const pointer = path.join(userDataDir, 'active-runtime.json');
    expect(JSON.parse(await readFile(pointer, 'utf8'))).toMatchObject({
      runtimeDir: staged.runtimeDir, previousRuntimeDir: srcV1, previousVersion: '2.0.1',
    });

    const rolled = await clearOrRollbackRuntimePointer(userDataDir);
    expect(rolled?.version).toBe('2.0.1');
    expect(JSON.parse(await readFile(pointer, 'utf8'))).toEqual(rolled);
    expect(readActiveRuntimePointer(userDataDir)?.runtimeDir).toBe(srcV1);

    // The effective fallback alone must not mask a stale pointer on disk.
    await expect(checkForUpdate({
      app: { getVersion: () => '2.0.1', getPath: () => userDataDir },
      getActiveRuntimeVersion: () => '2.0.1',
      deferredHotStaged: staged, idle: async () => true,
      applyHotRuntime: async () => {
        await rm(path.join(staged.runtimeDir, 'apps/web/dist/index.html'));
        throw Error('launch failed');
      },
    })).rejects.toThrow('launch failed');
    expect(JSON.parse(await readFile(pointer, 'utf8'))).toMatchObject({
      version: '2.0.1', runtimeDir: srcV1, rolledBackFrom: staged.version,
    });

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

it('persists the validator and manifest across checks, classifies 304 and bypasses it on force', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oagent-cache-'));
  try {
    const manifest = { version: '2.1.0', runtimeBundle: { file: 'runtime.zip', sha256: 'a'.repeat(64) } };
    const app = { getVersion: () => '2.0.0', getPath: () => dir };
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json(manifest, { headers: { ETag: '"v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(Response.json({ version: '3.0.0' }));
    const opts = { app, fetchImpl, checkOnly: true };
    expect(await checkForUpdate(opts)).toMatchObject({ kind: 'hot-runtime', updated: false, notModified: false });
    expect(JSON.parse(await readFile(path.join(dir, 'update-manifest-cache.json'), 'utf8')))
      .toMatchObject({ etag: '"v1"', manifest });
    expect(await checkForUpdate(opts)).toMatchObject({ notModified: true, latestVersion: '2.1.0', kind: 'hot-runtime' });
    expect(fetchImpl.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
    expect(await checkForUpdate({ ...opts, force: true })).toMatchObject({ kind: 'major-installer', updated: false });
    expect(fetchImpl.mock.calls[2][1].headers['If-None-Match']).toBeUndefined();
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(expect.stringMatching(/windows-update\.json$/)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('backs off to four hours and returns to jittered hourly checks on 304', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const check = vi.fn().mockRejectedValue(Error('offline'));
  const random = vi.fn().mockReturnValue(0.5);
  const scheduler = createUpdateScheduler({ check, random });
  try {
    scheduler.start();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    for (const minutes of [5, 10, 20, 40, 80, 160, 240, 240]) {
      const count = check.mock.calls.length;
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
      expect(check).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(check).toHaveBeenCalledTimes(count + 1);
    }
    check.mockResolvedValue({ notModified: true });
    random.mockReturnValueOnce(0).mockReturnValueOnce(1);
    await vi.advanceTimersToNextTimerAsync();
    for (const minutes of [54, 66]) {
      const before = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      expect(Date.now() - before).toBe(minutes * 60_000);
    }
    check.mockRejectedValueOnce(Error('offline'));
    await vi.advanceTimersToNextTimerAsync();
    const before = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - before).toBe(5 * 60_000);
  } finally {
    scheduler.stop();
    warn.mockRestore();
    vi.useRealTimers();
  }
});

it('skips recent wakes, schedules overdue and deferred wakes, prevents overlap and stops during a check', async () => {
  vi.useFakeTimers();
  let deferred = false;
  const check = vi.fn().mockResolvedValue({});
  const scheduler = createUpdateScheduler({ check, random: () => 1, hasDeferred: () => deferred });
  try {
    scheduler.start();
    await vi.advanceTimersByTimeAsync(20_000);
    scheduler.notifyResume();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(check).toHaveBeenCalledTimes(1);
    scheduler.notifyResume();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    deferred = true;
    let finish!: () => void;
    check.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    scheduler.notifyResume();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(check).toHaveBeenCalledTimes(3);
    scheduler.notifyResume();
    await expect(scheduler.run()).rejects.toThrow(/正在检查/);
    scheduler.stop();
    finish();
    await vi.runAllTimersAsync();
    expect(check).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    scheduler.stop();
    vi.useRealTimers();
  }
});

it('publishes a verified installer handoff before quitting without claiming installation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oagent-major-'));
  try {
    const file = path.join(dir, 'update-result.json');
    const sha256 = createHash('sha256').update('setup').digest('hex');
    const quit = vi.fn(() => JSON.parse(readFileSync(file, 'utf8')));
    const app = { getVersion: () => '2.0.0', getPath: () => dir, quit };
    await checkForUpdate({
      app, idle: async () => true,
      fetchImpl: vi.fn().mockResolvedValueOnce(Response.json({ version: '3.0.0', sha256 }))
        .mockResolvedValueOnce(new Response('setup')),
      launchInstaller: ({ setupExePath }: { setupExePath: string }) => {
        expect(readFileSync(setupExePath, 'utf8')).toBe('setup');
        const child = new EventEmitter();
        setImmediate(() => child.emit('spawn'));
        return child;
      },
      onBeforeMajorQuit: (result: unknown) => writeUpdateJson(file, result),
    });
    expect(quit).toHaveReturnedWith(expect.objectContaining({
      kind: 'major-installer', installerStarted: true, updated: false, deferred: true,
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  'missing server', 'missing web', 'directory', 'empty', 'invalid manifest',
  'invalid server package', 'outside root', 'linked parent', 'broken link',
])('rejects %s without replacing the active pointer', async issue => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'o-agent-integrity-'));
  const previous = path.join(dir, 'runtime-bundles', 'previous');
  const candidate = path.join(dir, issue === 'outside root' ? 'runtime-bundles-other' : 'runtime-bundles', 'candidate');
  const server = 'apps/server/dist/index.js';
  const web = 'apps/web/dist/index.html';
  const pointer = path.join(dir, 'active-runtime.json');
  try {
    for (const bundle of [previous, candidate]) {
      for (const file of [server, web, 'manifest.json']) {
        await mkdir(path.dirname(path.join(bundle, file)), { recursive: true });
        await writeFile(path.join(bundle, file), file === 'manifest.json' ? '{}' : bundle);
      }
    }
    const old = { version: '2.0.1', runtimeDir: previous };
    await writeActiveRuntimePointer(dir, old);
    const before = await readFile(pointer);
    const original = await stat(pointer, { bigint: true });
    const entry = path.join(candidate, server);
    switch (issue) {
      case 'missing server': await rm(entry); break;
      case 'missing web': await rm(path.join(candidate, web)); break;
      case 'directory': await rm(entry); await mkdir(entry); break;
      case 'empty': await writeFile(entry, ''); break;
      case 'invalid manifest': await writeFile(path.join(candidate, 'manifest.json'), '{'); break;
      case 'invalid server package': await writeFile(path.join(candidate, 'apps/server/package.json'), 'null'); break;
      case 'linked parent':
      case 'broken link':
        await rm(path.dirname(entry), { recursive: true });
        await symlink(path.join(previous, issue === 'linked parent' ? 'apps/server/dist' : 'absent'),
          path.dirname(entry), 'junction');
        break;
    }
    await expect(writeActiveRuntimePointer(dir, { version: '2.0.2', runtimeDir: candidate }))
      .rejects.toMatchObject({ code: 'INVALID_RUNTIME_BUNDLE', bundleDir: candidate, artifact: expect.any(String) });
    expect(await readFile(pointer)).toEqual(before);
    expect(await stat(pointer, { bigint: true })).toMatchObject({ ino: original.ino, mtimeNs: original.mtimeNs });
    expect(readActiveRuntimePointer(dir)).toEqual(old);
    expect(await readFile(path.join(previous, server), 'utf8')).toBe(previous);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
