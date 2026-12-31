const { createHash } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createWriteStream, createReadStream } = require('node:fs');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const DEFAULT_RELEASES_BASE = 'https://github.com/anifled12138/O-agent/releases/latest/download/';
const ACTIVE_RUNTIME_FILE = 'active-runtime.json';
const RUNTIME_BUNDLES_DIR = 'runtime-bundles';

function getReleasesBaseUrl() {
  const override = process.env.O_AGENT_UPDATE_URL;
  if (typeof override === 'string' && /^https?:\/\//i.test(override.trim())) {
    return override.trim().endsWith('/') ? override.trim() : override.trim() + '/';
  }
  return DEFAULT_RELEASES_BASE;
}

function isValidSemver(v) {
  return typeof v === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(v);
}

function compareSemver(a, b) {
  if (!isValidSemver(a) || !isValidSemver(b)) throw Error('版本号无效');
  const pa = a.split('.').map(BigInt);
  const pb = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function newer(candidate, current) {
  return compareSemver(candidate, current) > 0;
}

async function verifyDigest(file, expected) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected)) throw Error('SHA-256 格式无效');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== expected.toLowerCase()) throw Error('安装包 SHA-256 校验失败');
}

async function verifyUpdateBundle(file, manifest, currentVersion) {
  const { version, sha256 } = manifest ?? {};
  if (!newer(version, currentVersion)) throw Error('更新版本必须高于当前版本');
  await verifyDigest(file, sha256);
  return version;
}

async function download(response, file, expected) {
  if (!response.ok || !response.body || !/^[a-f0-9]{64}$/i.test(expected)) throw Error('安装包信息无效');
  await pipeline(response.body, createWriteStream(file, { flags: 'wx' }));
  await verifyDigest(file, expected);
}

/**
 * Decide whether a remote manifest requires no update, a 2-second minor hot runtime swap,
 * or a major silent Electron shell reinstall.
 */
function classifyUpdate(manifest, currentRuntimeVersion, currentShellVersion) {
  if (!manifest || !isValidSemver(manifest.version)) {
    return { kind: 'none' };
  }
  const effectiveRuntime = isValidSemver(currentRuntimeVersion) ? currentRuntimeVersion : currentShellVersion;
  if (!newer(manifest.version, effectiveRuntime)) {
    return { kind: 'none' };
  }

  const bundle = manifest.runtimeBundle;
  const minShell =
    (bundle && isValidSemver(bundle.minShellVersion) ? bundle.minShellVersion : null) ||
    (isValidSemver(manifest.minShellVersion) ? manifest.minShellVersion : null) ||
    currentShellVersion;

  const shellCompatible = compareSemver(currentShellVersion, minShell) >= 0;
  if (
    shellCompatible &&
    bundle &&
    typeof bundle.file === 'string' &&
    bundle.file.trim() &&
    typeof bundle.sha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(bundle.sha256)
  ) {
    return {
      kind: 'hot-runtime',
      version: isValidSemver(bundle.version) ? bundle.version : manifest.version,
      file: bundle.file.trim(),
      sha256: bundle.sha256,
      commit: bundle.commit || manifest.commit || '',
    };
  }

  return {
    kind: 'major-installer',
    version: manifest.version,
    file: 'O-Agent-Setup-x64.exe',
    sha256: manifest.sha256,
    commit: manifest.commit || '',
  };
}

function getActiveRuntimePointerPath(userDataDir) {
  return path.join(userDataDir, ACTIVE_RUNTIME_FILE);
}

function getRuntimeBundlesRoot(userDataDir) {
  return path.join(userDataDir, RUNTIME_BUNDLES_DIR);
}

function readPointerMetadata(userDataDir) {
  try {
    return JSON.parse(fsSync.readFileSync(getActiveRuntimePointerPath(userDataDir), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

function canonicalBundlesRoot(userDataDir) {
  const user = fsSync.realpathSync.native(userDataDir);
  const root = fsSync.realpathSync.native(getRuntimeBundlesRoot(userDataDir));
  if (path.relative(getRuntimeBundlesRoot(user), root) !== '') {
    throw Error('runtime-bundles resolves outside its expected location');
  }
  return root;
}

function validateRuntimeBundle(bundleDir, userDataDir) {
  let artifact = 'runtime-bundles';
  try {
    const root = canonicalBundlesRoot(userDataDir);
    if (typeof bundleDir !== 'string' || !path.isAbsolute(bundleDir)) throw Error('Expected an absolute bundle path');
    const dir = fsSync.realpathSync.native(bundleDir);
    // Staging and hot-push both create direct children. Pruning operates on that same unit.
    if (path.relative(root, path.dirname(dir)) !== '' || !fsSync.lstatSync(bundleDir).isDirectory()) {
      throw Error('Expected a directory directly under ' + root);
    }
    const required = ['apps/server/dist/index.js', 'apps/web/dist/index.html'];
    const manifests = ['manifest.json', 'runtime-manifest.json', 'windows-update.json', 'package.json', 'apps/server/package.json'];
    for (artifact of [...required, ...manifests]) {
      const file = path.join(dir, artifact);
      const stat = fsSync.lstatSync(file, { throwIfNoEntry: false });
      const manifest = manifests.includes(artifact);
      if (!stat && manifest) continue;
      if (!stat?.isFile() || !stat.size || path.relative(file, fsSync.realpathSync.native(file)) !== '') {
        throw Error('Expected a non-empty regular file inside the bundle');
      }
      if (manifest) {
        const value = JSON.parse(fsSync.readFileSync(file, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected a JSON object');
      }
    }
    return dir;
  } catch (cause) {
    throw Object.assign(new Error('热更新包缺少或损坏 ' + artifact + ': ' + cause.message, { cause }), {
      code: 'INVALID_RUNTIME_BUNDLE', bundleDir, artifact,
    });
  }
}

function hasRuntimeFiles(dir, userDataDir) {
  if (!dir) return false;
  try {
    validateRuntimeBundle(dir, userDataDir);
    return true;
  } catch (error) {
    if (error.code !== 'INVALID_RUNTIME_BUNDLE') throw error;
    return false;
  }
}

function previousRuntime(raw, userDataDir) {
  if (!hasRuntimeFiles(raw?.previousRuntimeDir, userDataDir)) return null;
  return {
    version: typeof raw.previousVersion === 'string' && raw.previousVersion.trim() ? raw.previousVersion : 'bundled',
    runtimeDir: raw.previousRuntimeDir,
    rolledBackFrom: raw.version,
  };
}

function readActiveRuntimePointer(userDataDir) {
  const raw = readPointerMetadata(userDataDir);
  if (!hasRuntimeFiles(raw?.runtimeDir, userDataDir)) return previousRuntime(raw, userDataDir);
  return raw;
}

async function writeActiveRuntimePointer(userDataDir, payload) {
  validateRuntimeBundle(payload.runtimeDir, userDataDir);
  const pointerPath = getActiveRuntimePointerPath(userDataDir);
  await writeUpdateJson(pointerPath, payload);
  const verified = readActiveRuntimePointer(userDataDir);
  if (!verified || verified.runtimeDir !== payload.runtimeDir || verified.version !== payload.version) {
    throw Error('热更新指针回读校验失败');
  }
  return verified;
}

async function clearOrRollbackRuntimePointer(userDataDir, failedDir) {
  const pointerPath = getActiveRuntimePointerPath(userDataDir);
  try {
    const current = readPointerMetadata(userDataDir);
    // Another push may have replaced the failed bundle while health checks ran.
    if (failedDir && current?.runtimeDir !== failedDir && hasRuntimeFiles(current?.runtimeDir, userDataDir)) return current;
    const previous = previousRuntime(current, userDataDir);
    // Startup may already have tried the fallback after the active files disappeared.
    if (previous && previous.runtimeDir !== (failedDir ?? current.runtimeDir)) {
      return await writeActiveRuntimePointer(userDataDir, { ...previous, updatedAt: new Date().toISOString() });
    }
    await fs.rm(pointerPath, { force: true });
    if (fsSync.lstatSync(pointerPath, { throwIfNoEntry: false })) throw Error('热更新指针清除失败');
    return null;
  } catch (err) {
    console.error('[O-Agent] 热更新回滚失败', err);
    throw err;
  }
}

async function extractArchive(archivePath, userDataDir, version) {
  await fs.mkdir(getRuntimeBundlesRoot(userDataDir), { recursive: true });
  const root = canonicalBundlesRoot(userDataDir);
  const targetDir = await fs.mkdtemp(path.join(root, version + '-'));
  try {
    const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
    await execFileAsync(tarCmd, ['-xf', archivePath, '-C', targetDir], { windowsHide: true });
    return validateRuntimeBundle(targetDir, userDataDir);
  } catch (error) {
    await fs.rm(targetDir, { recursive: true, force: true }).catch(err => console.warn('[O-Agent] 更新清理失败', err));
    throw error;
  }
}

function runtimeBundleKey(dir) {
  try {
    const canonical = fsSync.realpathSync.native(dir);
    return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Prune old extracted runtime bundles, keeping only the active + previous version.
 */
async function pruneOldRuntimeBundles(userDataDir, keepDirs) {
  if (!fsSync.existsSync(getRuntimeBundlesRoot(userDataDir))) return;
  const root = canonicalBundlesRoot(userDataDir);
  const keepSet = new Set(keepDirs.filter(Boolean).map(runtimeBundleKey).filter(key => key !== null));
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.resolve(path.join(root, entry.name));
    const key = runtimeBundleKey(full);
    if (key !== null && !keepSet.has(key)) {
      await fs.rm(full, { recursive: true, force: true }).catch(err => console.warn('[O-Agent] 更新清理失败', err));
    }
  }
}

async function stageHotRuntimeUpdate({ userDataDir, tempDir, releaseBaseUrl, plan, fetchImpl = fetch }) {
  if (!isValidSemver(plan.version) || !plan.file || /[\\/:]/.test(plan.file) || ['.', '..'].includes(plan.file)) {
    throw Error('Invalid runtime version or archive filename');
  }
  const tmp = await fs.mkdtemp(path.join(tempDir, 'oagent-hot-'));
  const archiveFile = path.join(tmp, plan.file);
  try {
    const res = await fetchImpl(releaseBaseUrl + plan.file, { signal: AbortSignal.timeout(180000) });
    await download(res, archiveFile, plan.sha256);
    const targetDir = await extractArchive(archiveFile, userDataDir, plan.version);
    return {
      version: plan.version,
      runtimeDir: targetDir,
      sha256: plan.sha256,
      commit: plan.commit || '',
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(err => console.warn('[O-Agent] 更新清理失败', err));
  }
}

/**
 * Build a detached Windows helper command that waits for the current Electron PID to exit cleanly,
 * runs the NSIS installer silently (/S), and automatically relaunches the upgraded app — zero clicks!
 */
function buildSilentWindowsReinstallArgs({ setupExePath, currentPid, relaunchExePath }) {
  const esc = (s) => String(s).replace(/'/g, "''");
  const script = [
    `$ErrorActionPreference = 'SilentlyContinue'`,
    `Wait-Process -Id ${Number(currentPid)} -Timeout 30`,
    `Start-Sleep -Milliseconds 400`,
    `$p = Start-Process -FilePath '${esc(setupExePath)}' -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden`,
    `if ($p -and $p.ExitCode -eq 0 -and (Test-Path '${esc(relaunchExePath)}')) {`,
    `  Start-Process -FilePath '${esc(relaunchExePath)}'`,
    `}`,
  ].join('; ');
  return ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script];
}

function launchSilentMajorInstaller({ setupExePath, currentPid, relaunchExePath }) {
  if (process.platform === 'win32') {
    const psArgs = buildSilentWindowsReinstallArgs({ setupExePath, currentPid, relaunchExePath });
    const child = spawn('powershell.exe', psArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return child;
  }
  const child = spawn(setupExePath, ['/S'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function checkOfflineUpdate(app, dialog) {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: '选择与 windows-update.json 放在同一目录的安装包',
    properties: ['openFile'],
    filters: [{ name: 'O-Agent 安装包', extensions: ['exe'] }],
  });
  if (canceled || !filePaths.length) return;
  const file = filePaths[0];
  const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(file), 'windows-update.json'), 'utf8'));
  const version = await verifyUpdateBundle(file, manifest, app.getVersion());
  await dialog.showMessageBox({
    message: '版本 ' + version + ' 的安装包与清单 SHA-256 一致',
    detail: '仅校验版本和文件完整性，未验证发布者身份，未执行安装。',
  });
}

async function writeUpdateJson(file, value) {
  const tmp = file + '.' + require('node:crypto').randomUUID() + '.tmp';
  const body = JSON.stringify(value);
  try {
    await fs.writeFile(tmp, body, { mode: 0o600, flag: 'wx', flush: true });
    await fs.rename(tmp, file);
    if (await fs.readFile(file, 'utf8') !== body) throw Error('更新文件回读失败 ' + file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function fetchManifestWithCache({ userDataDir, releaseBaseUrl = getReleasesBaseUrl(), force = false, fetchImpl = fetch }) {
  const url = releaseBaseUrl + 'windows-update.json';
  const file = path.join(userDataDir, 'update-manifest-cache.json');
  let cached;
  if (!force) {
    try {
      const entry = JSON.parse(await fs.readFile(file, 'utf8'));
      if (entry?.url === url && entry.etag && isValidSemver(entry.manifest?.version)) cached = entry;
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('[O-Agent] 无法读取更新缓存', err);
    }
  }
  const res = await fetchImpl(url, {
    headers: cached ? { 'If-None-Match': cached.etag } : {},
    cache: force ? 'no-store' : 'no-cache',
    // Preserve the existing Desktop manifest network deadline.
    signal: AbortSignal.timeout(12_000),
  });
  // Reclassify on 304: a previous check-only or failed download did not activate this release.
  if (res.status === 304 && cached) return { manifest: cached.manifest, notModified: true };
  if (!res.ok) throw Error('版本清单不可用 HTTP ' + res.status);
  const manifest = await res.json();
  if (!isValidSemver(manifest?.version)) throw Error('版本清单无效');
  await fs.mkdir(userDataDir, { recursive: true });
  await writeUpdateJson(file, { url, etag: res.headers.get('etag'), manifest });
  return { manifest, notModified: false };
}

function createUpdateScheduler({ check, hasDeferred = () => false, random = Math.random }) {
  // CDN polling policy: spread hourly checks and offline retries by +/-10% to avoid a thundering herd.
  const baseIntervalMs = 60 * 60_000;
  const jitter = ms => Math.round(ms * (1 + (random() * 2 - 1) * 0.1));
  // Offline policy doubles from five minutes to a four-hour nominal ceiling before jitter.
  const retryStart = 5 * 60_000;
  const retryCap = 4 * 60 * 60_000;
  let retryMs = 0;
  let lastCheckedAt = null;
  let timer;
  let inFlight = false;
  let running = false;

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => run().catch(err => console.warn('[O-Agent AutoUpdate]', err)), delay);
    timer.unref?.();
  }

  async function run(options) {
    if (inFlight) throw Error('正在检查更新，请稍后重试');
    inFlight = true;
    clearTimeout(timer);
    try {
      const result = await check(options);
      retryMs = 0;
      return result;
    } catch (err) {
      retryMs = retryMs ? Math.min(retryCap, retryMs * 2) : retryStart;
      throw err;
    } finally {
      lastCheckedAt = Date.now();
      inFlight = false;
      if (running) schedule(jitter(retryMs || baseIntervalMs));
    }
  }

  return {
    run,
    start() {
      if (running) return;
      running = true;
      if (!inFlight) schedule(20_000); // Leave cold startup undisturbed for 20 seconds.
    },
    notifyResume() {
      if (!running || inFlight) return;
      if (lastCheckedAt === null || Date.now() - lastCheckedAt >= baseIntervalMs || hasDeferred()) {
        schedule(10_000); // Allow ten seconds for network reconnection after wake.
      }
    },
    stop() {
      running = false;
      clearTimeout(timer);
    },
  };
}

/**
 * Unified two-tier updater:
 * - Minor/patch updates (`hot-runtime`): downloads ~2-4MB runtime bundle, verifies SHA-256,
 *   waits for idle, hot-swaps backend + refreshes window in ~1.5s without exiting Electron.
 * - Major shell updates (`major-installer`): downloads setup exe, verifies SHA-256, waits for idle,
 *   exits cleanly and runs silent `/S` reinstall + automatic relaunch with zero user clicks.
 */
async function checkForUpdate({
  app,
  dialog,
  idle,
  prepareQuit,
  getActiveRuntimeVersion,
  applyHotRuntime,
  notify,
  silent = false,
  force = false,
  checkOnly = false,
  deferredHotStaged,
  onBeforeMajorQuit,
  launchInstaller = launchSilentMajorInstaller,
  fetchImpl = fetch,
}) {
  const releaseBase = getReleasesBaseUrl();
  const userDataDir = app.getPath('userData');
  const shellVersion = app.getVersion();
  const currentVersion = getActiveRuntimeVersion?.() || shellVersion;
  const available = deferredHotStaged && hasRuntimeFiles(deferredHotStaged.runtimeDir, userDataDir);
  const pending = !checkOnly && available && newer(deferredHotStaged.version, isValidSemver(currentVersion) ? currentVersion : shellVersion)
    && await idle() ? deferredHotStaged : null;
  const { manifest, notModified } = pending
    ? { manifest: pending, notModified: false }
    : await fetchManifestWithCache({ userDataDir, releaseBaseUrl: releaseBase, force, fetchImpl });
  const plan = pending ? { ...pending, kind: 'hot-runtime' } : classifyUpdate(manifest, currentVersion, shellVersion);
  const result = { currentVersion, latestVersion: manifest.version, notModified, kind: plan.kind,
    version: plan.version || currentVersion, updated: false, deferred: false };
  if (checkOnly) return result;
  if (plan.kind === 'none') {
    if (!silent && dialog) {
      await dialog.showMessageBox({ message: '当前已是最新版本 ' + currentVersion });
    }
    return result;
  }

  // Tier 1: Minor/Patch zero-click hot runtime update
  if (plan.kind === 'hot-runtime') {
    const reusable = available && deferredHotStaged.version === plan.version && deferredHotStaged.sha256 === plan.sha256;
    const staged = reusable ? deferredHotStaged : await stageHotRuntimeUpdate({
      userDataDir,
      tempDir: app.getPath('temp'),
      releaseBaseUrl: releaseBase,
      plan,
      fetchImpl,
    });
    if (!(await idle())) {
      if (!silent && dialog) {
        await dialog.showMessageBox({
          message: `已后台下载热更新 v${plan.version}，当前有任务正在运行，将在空闲后自动切换。`,
        });
      }
      return { ...result, deferred: true, staged };
    }
    if (!applyHotRuntime || !getActiveRuntimeVersion) throw Error('当前环境不支持热更新');
    const prev = readActiveRuntimePointer(userDataDir);
    try {
      await writeActiveRuntimePointer(userDataDir, {
        version: staged.version,
        runtimeDir: staged.runtimeDir,
        sha256: staged.sha256,
        commit: staged.commit,
        previousVersion: prev?.version || shellVersion,
        previousRuntimeDir: prev?.runtimeDir || null,
        updatedAt: new Date().toISOString(),
      });
      if (await applyHotRuntime(staged) === false || getActiveRuntimeVersion() !== staged.version ||
          readActiveRuntimePointer(userDataDir)?.runtimeDir !== staged.runtimeDir) {
        throw Error('热更新未生效');
      }
    } catch (err) {
      // A failed readback or launch can leave the new pointer on disk even when startup selects the fallback.
      const current = readPointerMetadata(userDataDir);
      if (current?.runtimeDir === staged.runtimeDir && current.version === staged.version && prev?.runtimeDir !== staged.runtimeDir) {
        await clearOrRollbackRuntimePointer(userDataDir, staged.runtimeDir);
      }
      throw err;
    }
    await pruneOldRuntimeBundles(userDataDir, [staged.runtimeDir, prev?.runtimeDir]);
    notify?.('O-Agent 已完成热更新', `已无感切换至 v${staged.version}，无需重新安装`);
    return { ...result, updated: true };
  }

  // Tier 2: Major Shell unattended silent reinstall
  const tmp = await fs.mkdtemp(path.join(app.getPath('temp'), 'oagent-update-'));
  const file = path.join(tmp, plan.file);
  try {
    await download(
      await fetchImpl(releaseBase + plan.file, { signal: AbortSignal.timeout(300000) }),
      file,
      plan.sha256,
    );
    if (!(await idle())) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(err => console.warn('[O-Agent] 更新清理失败', err));
      if (!silent) throw Error('仍有运行中的任务，请在完成后重试。');
      return { ...result, deferred: true };
    }
    notify?.('O-Agent 正在静默升级大版本', `即将自动安装 v${plan.version} 并重新启动`);
    const child = launchInstaller({
      setupExePath: file,
      currentPid: process.pid,
      relaunchExePath: process.execPath,
    });
    await require('node:events').once(child, 'spawn');
    // The installer cannot finish until this process exits. Report only the verified handoff.
    const handoff = { ...result, deferred: true, installerStarted: true };
    await onBeforeMajorQuit?.(handoff);
    await prepareQuit?.();
    app.quit();
    return handoff;
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(err => console.warn('[O-Agent] 更新清理失败', err));
    throw err;
  }
}

module.exports = {
  createUpdateScheduler,
  fetchManifestWithCache,
  writeUpdateJson,
  checkForUpdate,
  checkOfflineUpdate,
  verifyUpdateBundle,
  classifyUpdate,
  validateRuntimeBundle,
  stageHotRuntimeUpdate,
  readActiveRuntimePointer,
  writeActiveRuntimePointer,
  clearOrRollbackRuntimePointer,
  pruneOldRuntimeBundles,
  buildSilentWindowsReinstallArgs,
  newer,
  compareSemver,
  download,
};
