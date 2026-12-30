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

function readActiveRuntimePointer(userDataDir) {
  try {
    const pointerPath = getActiveRuntimePointerPath(userDataDir);
    if (!fsSync.existsSync(pointerPath)) return null;
    const raw = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
    if (!raw || typeof raw.runtimeDir !== 'string' || !raw.runtimeDir.trim()) return null;
    const serverEntry = path.join(raw.runtimeDir, 'apps', 'server', 'dist', 'index.js');
    const webIndex = path.join(raw.runtimeDir, 'apps', 'web', 'dist', 'index.html');
    if (!fsSync.existsSync(serverEntry) || !fsSync.existsSync(webIndex)) return null;
    return raw;
  } catch {
    return null;
  }
}

async function writeActiveRuntimePointer(userDataDir, payload) {
  await fs.mkdir(userDataDir, { recursive: true });
  const pointerPath = getActiveRuntimePointerPath(userDataDir);
  const tmpPath = `${pointerPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.rename(tmpPath, pointerPath);
  const verified = readActiveRuntimePointer(userDataDir);
  if (!verified || verified.runtimeDir !== payload.runtimeDir) {
    throw Error('热更新指针回读校验失败');
  }
  return verified;
}

async function clearOrRollbackRuntimePointer(userDataDir) {
  const pointerPath = getActiveRuntimePointerPath(userDataDir);
  try {
    if (!fsSync.existsSync(pointerPath)) return null;
    const current = JSON.parse(fsSync.readFileSync(pointerPath, 'utf8'));
    if (
      current?.previousRuntimeDir &&
      fsSync.existsSync(path.join(current.previousRuntimeDir, 'apps', 'server', 'dist', 'index.js')) &&
      fsSync.existsSync(path.join(current.previousRuntimeDir, 'apps', 'web', 'dist', 'index.html'))
    ) {
      const rolled = {
        version: current.previousVersion || 'bundled',
        runtimeDir: current.previousRuntimeDir,
        rolledBackFrom: current.version,
        updatedAt: new Date().toISOString(),
      };
      await writeActiveRuntimePointer(userDataDir, rolled);
      return rolled;
    }
    await fs.rm(pointerPath, { force: true });
    return null;
  } catch {
    await fs.rm(pointerPath, { force: true }).catch(() => {});
    return null;
  }
}

async function extractArchive(archivePath, targetDir) {
  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.mkdir(targetDir, { recursive: true });
  const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';
  await execFileAsync(tarCmd, ['-xf', archivePath, '-C', targetDir], { windowsHide: true });
  const serverEntry = path.join(targetDir, 'apps', 'server', 'dist', 'index.js');
  const webIndex = path.join(targetDir, 'apps', 'web', 'dist', 'index.html');
  if (!fsSync.existsSync(serverEntry) || !fsSync.existsSync(webIndex)) {
    await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    throw Error('热更新包缺少必需的服务端或前端产物');
  }
}

/**
 * Prune old extracted runtime bundles, keeping only the active + previous version.
 */
async function pruneOldRuntimeBundles(userDataDir, keepDirs) {
  const root = getRuntimeBundlesRoot(userDataDir);
  if (!fsSync.existsSync(root)) return;
  const keepSet = new Set(keepDirs.filter(Boolean).map((d) => path.resolve(d).toLowerCase()));
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.resolve(path.join(root, entry.name));
    if (!keepSet.has(full.toLowerCase())) {
      await fs.rm(full, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function stageHotRuntimeUpdate({ userDataDir, tempDir, releaseBaseUrl, plan, fetchImpl = fetch }) {
  const tmp = await fs.mkdtemp(path.join(tempDir, 'oagent-hot-'));
  const archiveFile = path.join(tmp, plan.file);
  const bundlesRoot = getRuntimeBundlesRoot(userDataDir);
  const targetDir = path.join(bundlesRoot, `${plan.version}-${Date.now().toString(36)}`);
  try {
    const res = await fetchImpl(releaseBaseUrl + plan.file, { signal: AbortSignal.timeout(180000) });
    await download(res, archiveFile, plan.sha256);
    await extractArchive(archiveFile, targetDir);
    return {
      version: plan.version,
      runtimeDir: targetDir,
      sha256: plan.sha256,
      commit: plan.commit || '',
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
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
  fetchImpl = fetch,
}) {
  const releaseBase = getReleasesBaseUrl();
  const res = await fetchImpl(releaseBase + 'windows-update.json', { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error('版本清单不可用 HTTP ' + res.status);
  const manifest = await res.json();

  const shellVersion = app.getVersion();
  const runtimeVersion = typeof getActiveRuntimeVersion === 'function' ? getActiveRuntimeVersion() : shellVersion;
  const plan = classifyUpdate(manifest, runtimeVersion, shellVersion);

  if (plan.kind === 'none') {
    if (!silent && dialog) {
      await dialog.showMessageBox({ message: '当前已是最新版本 ' + runtimeVersion });
    }
    return { updated: false, kind: 'none', version: runtimeVersion };
  }

  // Tier 1: Minor/Patch zero-click hot runtime update
  if (plan.kind === 'hot-runtime') {
    const userDataDir = app.getPath('userData');
    const staged = await stageHotRuntimeUpdate({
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
      return { updated: false, deferred: true, kind: 'hot-runtime', staged };
    }
    const prev = readActiveRuntimePointer(userDataDir);
    await writeActiveRuntimePointer(userDataDir, {
      version: staged.version,
      runtimeDir: staged.runtimeDir,
      sha256: staged.sha256,
      commit: staged.commit,
      previousVersion: prev?.version || shellVersion,
      previousRuntimeDir: prev?.runtimeDir || null,
      updatedAt: new Date().toISOString(),
    });
    if (typeof applyHotRuntime === 'function') {
      await applyHotRuntime(staged);
    }
    await pruneOldRuntimeBundles(userDataDir, [staged.runtimeDir, prev?.runtimeDir]);
    notify?.('O-Agent 已完成热更新', `已无感切换至 v${staged.version}，无需重新安装`);
    return { updated: true, kind: 'hot-runtime', version: staged.version };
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
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
      if (!silent) throw Error('仍有运行中的任务，请在完成后重试。');
      return { updated: false, deferred: true, kind: 'major-installer', version: plan.version };
    }
    notify?.('O-Agent 正在静默升级大版本', `即将自动安装 v${plan.version} 并重新启动`);
    if (typeof prepareQuit === 'function') await prepareQuit();
    launchSilentMajorInstaller({
      setupExePath: file,
      currentPid: process.pid,
      relaunchExePath: process.execPath,
    });
    app.quit();
    return { updated: true, kind: 'major-installer', version: plan.version };
  } catch (err) {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

module.exports = {
  checkForUpdate,
  checkOfflineUpdate,
  verifyUpdateBundle,
  classifyUpdate,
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
