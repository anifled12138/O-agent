const { app, BrowserWindow, Notification, dialog, ipcMain, powerMonitor, shell, session } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

const { createTray } = require('./tray.cjs');
const { createSupervisor, createQuitGuard, readRuntime, runtimeStatus } = require('./supervisor.cjs');
const {
  checkForUpdate,
  createUpdateScheduler,
  writeUpdateJson,
  readActiveRuntimePointer,
  clearOrRollbackRuntimePointer,
  pruneOldRuntimeBundles,
} = require('./update.cjs');
const smoke = process.env.O_AGENT_SMOKE === '1';
const silent = process.argv.includes('--silent');
let diagnosticWindow;

let mainWindow = null;
let updateTray;
let backendChild = null;
let backendPort = 8787;
const backendToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let startupError = '';
let showOnReady = !silent;
let activeRuntimeVersion = app.getVersion();
let hotReloadInFlight = false;
let deferredHotStaged = null;
let updateRequestWatcher;
const updateScheduler = createUpdateScheduler({
  check: runDesktopUpdate,
  hasDeferred: () => Boolean(deferredHotStaged),
});
let hotTriggerWatcher = null;

// Enforce single desktop instance — exit immediately if another instance holds the lock
if (process.platform === 'win32') {
  app.setAppUserModelId('dev.oagent.harness');
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', (_, args) => {
    if (!args.includes('--silent')) openWorkbench();
  });
}

function openWorkbench() {
  showOnReady = true;
  const win = diagnosticWindow ?? mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function getDataDir() {
  const configured = process.env.HARNESS_DATA_DIR?.trim();
  if (!smoke && configured) {
    if (!path.isAbsolute(configured)) throw new Error('HARNESS_DATA_DIR 需要绝对路径');
    if (fs.existsSync(path.join(configured, '.copy-incomplete'))) throw Error('数据复制未完成，请使用原目录');
    return path.resolve(configured);
  }
  return path.join(app.getPath('userData'), 'data');
}

function getDesktopEndpointPath() {
  return path.join(getDataDir(), 'desktop-endpoint.json');
}

function writeDesktopEndpoint(port) {
  if (smoke) return;
  try {
    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const endpointPath = getDesktopEndpointPath();
    const tmpPath = `${endpointPath}.${process.pid}.tmp`;
    const payload = JSON.stringify(
      {
        pid: process.pid,
        backendPid: backendChild?.pid ?? null,
        port,
        url: `http://127.0.0.1:${port}`,
        token: backendToken,
        dataDir,
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    );
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, endpointPath);
  } catch (err) {
    console.warn('[O-Agent Desktop] Failed to write desktop-endpoint.json:', err);
  }
}

function removeDesktopEndpoint() {
  try {
    const endpointPath = getDesktopEndpointPath();
    if (!fs.existsSync(endpointPath)) return;
    const raw = JSON.parse(fs.readFileSync(endpointPath, 'utf8'));
    if (raw && raw.pid && raw.pid !== process.pid) return;
    fs.rmSync(endpointPath, { force: true });
  } catch {
    // Ignore cleanup errors on shutdown
  }
}

function resolveRuntimePaths() {
  if (app.isPackaged) {
    const pointer = readActiveRuntimePointer(app.getPath('userData'));
    if (pointer) {
      activeRuntimeVersion = pointer.version || app.getVersion();
      return {
        cwd: pointer.runtimeDir,
        serverEntry: path.join(pointer.runtimeDir, 'apps', 'server', 'dist', 'index.js'),
        webDistDir: path.join(pointer.runtimeDir, 'apps', 'web', 'dist'),
        isHotBundle: true,
        runtimeVersion: activeRuntimeVersion,
      };
    }
    activeRuntimeVersion = app.getVersion();
    const runtimeRoot = path.join(process.resourcesPath, 'runtime');
    return {
      cwd: runtimeRoot,
      serverEntry: path.join(runtimeRoot, 'apps', 'server', 'dist', 'index.js'),
      webDistDir: path.join(runtimeRoot, 'apps', 'web', 'dist'),
      isHotBundle: false,
      runtimeVersion: activeRuntimeVersion,
    };
  }
  activeRuntimeVersion = app.getVersion();
  const repoRoot = path.resolve(__dirname, '../..');
  return {
    cwd: repoRoot,
    serverEntry: path.join(repoRoot, 'apps', 'server', 'dist', 'index.js'),
    webDistDir: path.join(repoRoot, 'apps', 'web', 'dist'),
    isHotBundle: false,
    runtimeVersion: activeRuntimeVersion,
  };
}

function getHotReloadTriggerPath() {
  return path.join(app.getPath('userData'), 'hot-reload-trigger.json');
}

function showDesktopNotice(title, body) {
  try {
    if (!Notification.isSupported()) return;
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    new Notification({
      title,
      body,
      icon: fs.existsSync(iconPath) ? iconPath : undefined,
    }).show();
  } catch {
    // Ignore OS notification errors
  }
}

async function hotReloadRuntime(stagedMeta) {
  if (!app.isPackaged || hotReloadInFlight || isQuitting || supervisor.phase !== 'online') return false;
  const userDataDir = app.getPath('userData');
  const pointer = readActiveRuntimePointer(userDataDir);
  if (!pointer || pointer.runtimeDir !== stagedMeta?.runtimeDir || pointer.version !== stagedMeta.version) return false;
  hotReloadInFlight = true;

  async function startAndRefresh() {
    if (isQuitting) throw Error('桌面端正在退出');
    startupError = '';
    backendChild = startManagedBackend(backendPort);
    if (!(await waitForHealth(backendPort)) || !backendChild) throw Error(startupError || '热更新服务未就绪');
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(`http://127.0.0.1:${backendPort}`);
    }
    if (!backendChild || isQuitting) throw Error(startupError || '本地服务在工作台加载时退出');
    writeDesktopEndpoint(backendPort);
  }

  try {
    await stopManagedBackend();
    await startAndRefresh();
    if (activeRuntimeVersion !== pointer.version || readActiveRuntimePointer(userDataDir)?.runtimeDir !== pointer.runtimeDir) {
      throw Error('热更新指针已变更');
    }
    console.log('[O-Agent Desktop] Hot runtime active:', activeRuntimeVersion);
    return true;
  } catch (error) {
    if (isQuitting) return false;
    console.error('[O-Agent Desktop] Hot runtime failed, recovering:', error);
    await stopManagedBackend();
    try {
      await clearOrRollbackRuntimePointer(userDataDir, pointer.runtimeDir);
      await startAndRefresh();
      showDesktopNotice('O-Agent 热更新已自动回滚', `新版本启动异常，已自动恢复至 ${activeRuntimeVersion}`);
      return false;
    } catch (recoveryError) {
      await stopManagedBackend();
      if (!isQuitting) supervisor.crashed(recoveryError);
      throw recoveryError;
    }
  } finally {
    hotReloadInFlight = false;
  }
}

async function isRuntimeIdle() {
  try {
    const info = await read();
    return runtimeStatus(info) === 'Online';
  } catch {
    return false;
  }
}

async function runDesktopUpdate({ force = false, checkOnly = false, silent = true, onBeforeMajorQuit } = {}) {
  if (isQuitting || hotReloadInFlight) throw Error('桌面端正在退出或切换运行时');
  if (!app.isPackaged && !checkOnly) throw Error('开发环境仅支持 --check-only');
  const result = await checkForUpdate({
    app, dialog, force, checkOnly, silent, onBeforeMajorQuit,
    idle: isRuntimeIdle,
    getActiveRuntimeVersion: () => activeRuntimeVersion,
    applyHotRuntime: hotReloadRuntime,
    notify: showDesktopNotice,
    // A manual tray check always refreshes the remote manifest.
    deferredHotStaged: silent ? deferredHotStaged : null,
    prepareQuit: async () => {
      isQuitting = true;
      supervisor.stop();
      await stopManagedBackend();
    },
  });
  if (!checkOnly) deferredHotStaged = result.staged || null;
  return result;
}

function watchUpdateRequests() {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const requestPath = path.join(dir, 'update-request.json');
  const resultPath = path.join(dir, 'update-result.json');
  const report = err => console.error('[O-Agent Update IPC]', err);

  async function consume() {
    // Claim synchronously before yielding so duplicate filesystem events cannot replay a request.
    let raw;
    try {
      raw = fs.readFileSync(requestPath, 'utf8');
      fs.unlinkSync(requestPath);
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    const req = JSON.parse(raw);
    if (!req?.requestId) throw Error('更新请求缺少 requestId');
    const checkOnly = Boolean(req.checkOnly);
    const currentVersion = activeRuntimeVersion;
    async function publish(result, error = null) {
      const deferred = Boolean(result.deferred);
      await writeUpdateJson(resultPath, {
        requestId: req.requestId,
        ok: !error && !deferred,
        updated: Boolean(result.updated), deferred, kind: result.kind || 'none',
        currentVersion, latestVersion: result.latestVersion || null,
        notModified: Boolean(result.notModified),
        error: error || (result.installerStarted ? '安装程序已启动，退出后安装，尚未验证新版本' :
          deferred ? '运行时忙，更新已推迟' : null),
        completedAt: new Date().toISOString(),
      });
    }
    let result;
    try {
      // Reject stale requests left by a terminated CLI after its IPC wait window.
      const expiry = (typeof req.requestedAt === 'number' ? req.requestedAt : Date.parse(req.requestedAt)) + (checkOnly ? 60_000 : 180_000);
      if (!Number.isFinite(expiry) || Date.now() > expiry) throw Error('更新请求已过期');
      result = await updateScheduler.run({ force: req.force !== false, checkOnly, silent: true, onBeforeMajorQuit: publish });
    } catch (err) {
      await publish({}, String(err));
      return;
    }
    if (!result.installerStarted) await publish(result);
  }

  const watcher = fs.watch(dir, (_event, name) => {
    if (!name || name === 'update-request.json') void consume().catch(report);
  });
  watcher.on('error', report);
  void consume().catch(report);
  return watcher;
}

function startBackgroundUpdater() {
  if (smoke) return;

  // Watch local hot-reload trigger file (used by `npm run desktop:hot-push` for 2s local updates)
  const userDataDir = app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  let triggerDebounce = null;
  try {
    hotTriggerWatcher = fs.watch(userDataDir, (_event, filename) => {
      if (filename !== 'hot-reload-trigger.json') return;
      clearTimeout(triggerDebounce);
      triggerDebounce = setTimeout(async () => {
        const triggerPath = getHotReloadTriggerPath();
        if (!fs.existsSync(triggerPath)) return;
        try {
          const payload = JSON.parse(fs.readFileSync(triggerPath, 'utf8'));
          fs.rmSync(triggerPath, { force: true });
          const ok = await hotReloadRuntime(payload);
          if (ok) {
            const ptr = readActiveRuntimePointer(userDataDir);
            await pruneOldRuntimeBundles(userDataDir, [ptr?.runtimeDir, ptr?.previousRuntimeDir]);
            showDesktopNotice('O-Agent 已热切换本地构建', `当前版本 ${activeRuntimeVersion}`);
          }
        } catch (err) {
          console.error('[O-Agent Desktop] Local hot-reload trigger failed:', err);
        }
      }, 150);
    });
  } catch (err) {
    console.warn('[O-Agent Desktop] Could not watch userData for hot-reload trigger:', err);
  }

  updateRequestWatcher = watchUpdateRequests();
  if (app.isPackaged) {
    powerMonitor.on('resume', updateScheduler.notifyResume);
    updateScheduler.start();
  }
}

function checkPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function pickAvailablePort(preferred = 8787) {
  if (await checkPortFree(preferred)) return preferred;
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 18787;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (backendChild && !isQuitting && Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v2/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.ok && data.authRequired && data.runtime?.kind === 'local') {
          const health = await backendHealth(port);
          if (health.authEnabled && health.eventChainValid && health.runtimeKind === 'desktop') return true;
        }
      }
    } catch (error) {
      if (Date.now() + 200 >= deadline) console.warn('[health]', error);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function backendHealth(port) {
  const res = await fetch('http://127.0.0.1:' + port + '/api/v2/eval/health', {
    headers: { Authorization: 'Bearer ' + backendToken },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw Error('服务鉴权失败 ' + res.status);
  return res.json();
}

function startManagedBackend(port, runtime = resolveRuntimePaths()) {
  const { cwd, serverEntry, webDistDir } = runtime;
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`找不到本地服务入口：${serverEntry}\n请先运行 npm run build`);
  }

  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) throw Error('缺少工作台页面文件，请重新安装应用。');
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  // Run the Node 24+ server directly via Electron's embedded Node runtime (works even without system Node!)
  const child = spawn(process.execPath, ['--no-warnings', serverEntry], {
    cwd,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      HARNESS_EXTENSION_DIALOG: '1',
      HARNESS_HOST: '127.0.0.1',
      HARNESS_PORT: String(port),
      HARNESS_AUTH_TOKEN: backendToken,
      HARNESS_DATA_DIR: dataDir,
      HARNESS_WEB_DIST: webDistDir,
      HARNESS_RUNTIME_KIND: 'local',
      HARNESS_RUNTIME_ID: `local_${os
        .hostname()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '_')}`,
      HARNESS_RUNTIME_NAME: `${os.hostname()} (桌面端)`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  child.on('message', async message => {
    if (message?.type !== 'extension-access' || typeof message.detail !== 'string') return;
    let allow = false;
    try {
      if (child === backendChild && mainWindow && !mainWindow.isDestroyed()) {
        const answer = await dialog.showMessageBox(mainWindow, {
          type: 'warning', title: 'O-Agent 扩展授权', message: '是否允许此扩展使用以下能力？',
          detail: message.detail, buttons: ['拒绝', '允许'], defaultId: 0, cancelId: 0,
        });
        allow = answer.response === 1;
      }
    } catch (error) { console.error('Extension approval unavailable', error); }
    if (child.connected) child.send({ type: 'extension-decision', id: message.id, allow });
  });
  child.stdout?.on('data', (chunk) => {
    process.stdout.write(`[O-Agent Server] ${chunk}`);
  });
  child.stderr?.on('data', (chunk) => {
    const code = String(chunk).match(/\b(?:EADDRINUSE|EACCES|EPERM|ENOSPC|SQLITE_[A-Z_]+|ERR_[A-Z_]+)\b/);
    if (code) startupError = code[0];
    process.stderr.write(`[O-Agent Server] ${chunk}`);
  });

  child.once('error', (error) => {
    startupError = error.message;
    console.error('[backend]', error);
  });
  child.once('close', (code, signal) => {
    if (backendChild !== child) return;
    backendChild = null;
    removeDesktopEndpoint();
    // The swap owns recovery and reuses the window's auth hook on the same port.
    if (hotReloadInFlight) return;
    session.defaultSession.webRequest.onBeforeSendHeaders(null);
    if (isQuitting) return;
    startupError ||= '本地服务意外退出 / ' + (signal ?? code);
    console.error('[backend]', startupError);
    supervisor.crashed(Error(startupError));
  });

  return child;
}

function stopManagedBackend() {
  removeDesktopEndpoint();
  if (!backendChild) return Promise.resolve();
  const child = backendChild;
  backendChild = null;
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };
    child.once('exit', finish);
    child.once('close', finish);
    // Allow graceful SIGTERM / WAL checkpoint first, then escalate to process-tree kill
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore if already dead
    }
    const hardTimer = setTimeout(() => {
      if (settled) return;
      try {
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (err) => {
            if (err && child.exitCode === null) {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
          });
        } else {
          child.kill('SIGKILL');
        }
      } catch (error) {
        console.error('服务停止失败', error);
      }
    }, 2500);
    const giveUpTimer = setTimeout(finish, 5000);
  });
}

async function createWindow(port) {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: 'O-Agent',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f7f7f8',
    titleBarStyle: 'hidden',
    ...(process.platform === 'win32'
      ? {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: '#27272a',
            height: 48,
          },
        }
      : {}),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const localOrigin = `http://127.0.0.1:${port}`;
  let rendererCrashTimestamps = [];
  let bootPhase = 'loading';
  let lastActivatingPlugin = null;

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[O-Agent Desktop] Renderer gone:', details, 'bootPhase=', bootPhase);
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    const now = Date.now();
    rendererCrashTimestamps = rendererCrashTimestamps.filter((ts) => now - ts < 60_000);
    rendererCrashTimestamps.push(now);
    const crashedDuringExtensions = bootPhase === 'activating' || bootPhase === 'shellReady';
    if (crashedDuringExtensions) {
      bootPhase = 'safe-mode';
      const safeUrl = `${localOrigin}/?safe-mode=1`;
      console.warn('[O-Agent Desktop] Reloading in Safe Mode after crash during extension boot:', lastActivatingPlugin);
      void mainWindow.loadURL(safeUrl).catch((err) => diagnose(err));
      return;
    }
    if (rendererCrashTimestamps.length <= 3) {
      void mainWindow.loadURL(localOrigin).catch((err) => diagnose(err));
    } else {
      void mainWindow.loadURL(`${localOrigin}/?safe-mode=1`).catch((err) => diagnose(err));
    }
  });

  mainWindow.on('unresponsive', () => {
    console.warn('[O-Agent Desktop] Window unresponsive during phase:', bootPhase, lastActivatingPlugin);
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (bootPhase === 'activating') {
      bootPhase = 'safe-mode';
      void mainWindow.loadURL(`${localOrigin}/?safe-mode=1`).catch((err) => diagnose(err));
    }
  });

  ipcMain.removeHandler('desktop:report-boot-phase');
  ipcMain.handle('desktop:report-boot-phase', (event, payload) => {
    if (!isTrustedIpcSender(event)) return;
    if (payload && typeof payload.phase === 'string') {
      bootPhase = payload.phase;
      if (payload.phase === 'activating' && payload.meta && typeof payload.meta.pluginId === 'string') {
        lastActivatingPlugin = payload.meta.pluginId;
      } else if (payload.phase === 'extensionsReady') {
        lastActivatingPlugin = null;
      }
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[O-Agent Desktop] Renderer loaded:', mainWindow?.webContents.getTitle());
  });

  mainWindow.once('ready-to-show', () => {
    if (!showOnReady) return;
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      showOnReady = false;
      mainWindow?.hide();
    }
  });

  // Open external links in system browser instead of navigating inside Electron
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      if (new URL(url).origin === localOrigin) return;
    } catch {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  // Strictly attach per-launch Bearer token ONLY to trusted mainFrame API calls;
  // NEVER inject Authorization into sandboxed plugin iframes (/plugin-ui/:ticket/*).
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`http://127.0.0.1:${port}/api/v2/*`, `http://127.0.0.1:${port}/.well-known/*`] },
    (details, callback) => {
      try {
        const target = new URL(details.url);
        const isMainFrame =
          mainWindow &&
          !mainWindow.isDestroyed() &&
          details.frame === mainWindow.webContents.mainFrame;
        if (isMainFrame && !target.pathname.startsWith('/plugin-ui/')) {
          details.requestHeaders.Authorization = `Bearer ${backendToken}`;
        }
      } catch {
        // Invalid URL: do not attach Authorization header
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );

  await mainWindow.loadURL(localOrigin);
}

function isTrustedIpcSender(event) {
  const senderUrl = event?.senderFrame?.url || '';
  return (
    event.senderFrame === mainWindow?.webContents.mainFrame &&
    senderUrl.startsWith(`http://127.0.0.1:${backendPort}/`)
  );
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:pick-directory', async (event) => {
    if (!isTrustedIpcSender(event) || !mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('desktop:pick-file', async (event, options) => {
    if (!isTrustedIpcSender(event) || !mainWindow) return null;
    const title = typeof options?.title === 'string' && options.title.trim() ? options.title.trim() : '选择文件';
    const rawFilters = Array.isArray(options?.filters) ? options.filters : [];
    const filters = rawFilters
      .filter((f) => f && typeof f.name === 'string' && Array.isArray(f.extensions))
      .map((f) => ({
        name: f.name,
        extensions: f.extensions.filter((e) => typeof e === 'string' && /^[a-z0-9]+$/i.test(e)),
      }))
      .filter((f) => f.extensions.length > 0);
    const res = await dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile'],
      filters: filters.length > 0 ? filters : undefined,
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('desktop:open-path', async (event, targetPath) => {
    if (!isTrustedIpcSender(event)) return false;
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    // Block remote UNC paths (\\server\share) and only open existing local directories
    if (targetPath.startsWith('\\\\') || targetPath.startsWith('//')) return false;
    const resolved = path.resolve(targetPath.trim());
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const err = await shell.openPath(resolved);
    return !err;
  });

  ipcMain.handle('desktop:open-external', async (event, url) => {
    if (!isTrustedIpcSender(event)) return false;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('desktop:info', (event) => {
    if (!isTrustedIpcSender(event)) return null;
    return {
      isDesktop: true,
      platform: process.platform,
      dataDir: getDataDir(),
      port: backendPort,
    };
  });

  ipcMain.handle('desktop:set-titlebar-theme', (event, payload) => {
    if (!isTrustedIpcSender(event) || !mainWindow || mainWindow.isDestroyed()) return false;
    if (typeof mainWindow.setTitleBarOverlay !== 'function') return false;
    const dark = Boolean(payload?.dark);
    const symbolColor =
      typeof payload?.symbolColor === 'string' && /^#[0-9a-f]{6}$/i.test(payload.symbolColor)
        ? payload.symbolColor
        : dark
          ? '#e4e4e7'
          : '#27272a';
    try {
      mainWindow.setTitleBarOverlay({
        color: '#00000000',
        symbolColor,
        height: 48,
      });
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('desktop:notify', (event, payload) => {
    if (!isTrustedIpcSender(event)) return false;
    if (!payload || typeof payload !== 'object') return false;
    if (!Notification.isSupported()) return false;
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'O-Agent';
    const body = typeof payload.body === 'string' ? payload.body.trim() : '';
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    try {
      const toast = new Notification({
        title,
        body,
        icon: fs.existsSync(iconPath) ? iconPath : undefined,
        // Renderer plays a clean synthesized chime when enabled to avoid double OS sounds.
        silent: payload.silent !== false,
      });
      toast.on('click', () => {
        openWorkbench();
        if (sessionId && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('desktop:focus-session', sessionId);
        }
      });
      toast.show();
      return true;
    } catch {
      return false;
    }
  });
}

function diagnose(error) {
  session.defaultSession.webRequest.onBeforeSendHeaders(null);
  stopManagedBackend();
  mainWindow?.destroy();
  mainWindow = null;
  console.error(error);
  if (smoke) return app.exit(1);
  const reason = String(error).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  diagnosticWindow = new BrowserWindow({
    width: 660,
    height: 430,
    autoHideMenuBar: true,
    title: 'O-Agent 启动诊断',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const page = `<!doctype html><meta charset="utf-8"><style>
    body{font:16px/1.7 "Microsoft YaHei";padding:28px;color:#182735}
    pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f2f4f8;padding:16px}
    a{color:#175f95;margin-right:24px}</style><h2>本地服务未就绪</h2>
    <pre>${reason}</pre>请检查数据目录写入权限、磁盘空间及安装文件完整性。端口 ${backendPort}
    <p><a href="action:retry">重试</a><a href="action:data">打开数据目录</a><a href="action:quit">退出</a>`;
  diagnosticWindow.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (url === 'action:data') void shell.openPath(getDataDir());
    if (url === 'action:quit') app.quit();
    if (url === 'action:retry') {
      diagnosticWindow.destroy();
      diagnosticWindow = null;
      void supervisor.start();
    }
  });
  diagnosticWindow.on('close', () => {
    if (!isQuitting) app.quit();
  });
  void diagnosticWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
}

async function launch() {
  try {
    backendPort = await pickAvailablePort(backendPort);
    if (isQuitting) return;
    startupError = '';
    const runtime = resolveRuntimePaths();
    backendChild = startManagedBackend(backendPort, runtime);
    if (!(await waitForHealth(backendPort)) || !backendChild) {
      // Only roll back the bundle actually launched, even if another push arrived during startup.
      if (runtime.isHotBundle && !isQuitting) {
        console.error('[O-Agent Desktop] Active hot runtime failed startup, rolling back:', runtime.runtimeVersion);
        await stopManagedBackend();
        await clearOrRollbackRuntimePointer(app.getPath('userData'), runtime.cwd);
        if (isQuitting) return;
        backendChild = startManagedBackend(backendPort);
        if (!(await waitForHealth(backendPort)) || !backendChild) {
          throw Error(startupError || '回滚内置运行时后服务仍未就绪，请检查本地数据库和事件链。');
        }
      } else {
        throw Error(startupError || '服务启动或鉴权检查超时，请检查本地数据库和事件链。');
      }
    }
    writeDesktopEndpoint(backendPort);
    if (mainWindow && !mainWindow.isDestroyed()) showOnReady = mainWindow.isVisible();
    mainWindow?.destroy();
    await createWindow(backendPort);
    if (!backendChild) throw Error(startupError || '本地服务在工作台加载时退出');
    if (smoke) {
      const verified = await mainWindow.webContents.executeJavaScript(`(async () => {
        for (let i=0; i<80 && !document.querySelector('#root > *'); i++)
          await new Promise(r => setTimeout(r,100));
        const health = await (await fetch('/api/v2/eval/health')).json();
        return !!document.querySelector('#root > *') && health.authEnabled && health.eventChainValid &&
          health.runtimeKind === 'desktop' && (await window.oDesktop.getInfo())?.isDesktop;
      })()`);
      if (!verified || mainWindow.isVisible()) throw Error('UI, auth or silent startup failed');
      fs.writeFileSync(path.join(app.getPath('userData'), 'smoke.passed'), app.getVersion());
      app.quit();
    }
  } catch (error) {
    session.defaultSession.webRequest.onBeforeSendHeaders(null);
    await stopManagedBackend();
    console.error('[startup]', error);
    throw error;
  }
}

const supervisor = createSupervisor({
  launch,
  maxRestarts: smoke ? 0 : 6,
  onStatus: phase => updateTray?.(phase),
  onFailure: error => diagnose(Error('本地服务启动失败，已停止自动重试。' + error.message)),
});

const read = () => readRuntime(backendPort);

if (gotLock) {
  app.whenReady().then(() => {
    registerIpcHandlers();
    if (!smoke) {
      updateTray = createTray({
        open: openWorkbench,
        dataDir: getDataDir(),
        read,
        getActiveRuntimeVersion: () => activeRuntimeVersion,
        runUpdate: updateScheduler.run,
        chooseWorkspace() {
          openWorkbench();
          if (supervisor.phase === 'online' && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('desktop:choose-workspace');
          }
        },
      });
      startBackgroundUpdater();
    }
    return supervisor.start();
  }).catch(diagnose);
}

app.on('before-quit', createQuitGuard({
  smoke,
  read,
  hasChild: () => !!backendChild,
  async confirm(message) {
    const { response } = await dialog.showMessageBox({
      type: 'warning', title: '确认退出 O-Agent', message,
      defaultId: 0, cancelId: 0, buttons: ['继续运行', '退出并停止服务'],
    });
    return response === 1;
  },
  async shutdown() {
    isQuitting = true;
    updateScheduler.stop();
    if (app.isReady()) powerMonitor.removeListener('resume', updateScheduler.notifyResume);
    updateRequestWatcher?.close();
    hotTriggerWatcher?.close();
    supervisor.stop();
    await stopManagedBackend();
  },
  quit: () => app.quit(),
  report: error => dialog.showErrorBox('无法确认退出', String(error)),
}));

app.on('window-all-closed', () => {
  // Keep serving until explicit tray exit.
});
