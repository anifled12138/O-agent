const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage, session } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

const { checkForUpdate } = require('./update.cjs');
const smoke = process.env.O_AGENT_SMOKE === '1';
const silent = process.argv.includes('--silent');
let diagnosticWindow;
let starting = false;
let restartTimer;
let updatePending = false;
const loginArgs = { path: process.execPath, args: ['--silent'] };

let mainWindow = null;
let tray = null;
let backendChild = null;
let backendPort = 8787;
const backendToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let restartAttempts = 0;
let lastHealthyAt = 0;
let startupError = '';
let showOnReady = !silent;

// Enforce single desktop instance — exit immediately if another instance holds the lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', (_, args) => {
    if (args.includes('--silent')) return;
    showOnReady = true;
    if (diagnosticWindow) return diagnosticWindow.focus();
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function getDataDir() {
  return path.join(app.getPath('userData'), 'data');
}

function resolveRuntimePaths() {
  if (app.isPackaged) {
    const runtimeRoot = path.join(process.resourcesPath, 'runtime');
    return {
      cwd: runtimeRoot,
      serverEntry: path.join(runtimeRoot, 'apps', 'server', 'dist', 'index.js'),
      webDistDir: path.join(runtimeRoot, 'apps', 'web', 'dist'),
    };
  }
  const repoRoot = path.resolve(__dirname, '../..');
  return {
    cwd: repoRoot,
    serverEntry: path.join(repoRoot, 'apps', 'server', 'dist', 'index.js'),
    webDistDir: path.join(repoRoot, 'apps', 'web', 'dist'),
  };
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
    } catch {
      // retry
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

function startManagedBackend(port) {
  const { cwd, serverEntry, webDistDir } = resolveRuntimePaths();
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
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout?.on('data', (chunk) => {
    process.stdout.write(`[O-Agent Server] ${chunk}`);
  });
  child.stderr?.on('data', (chunk) => {
    const code = String(chunk).match(/\b(?:EADDRINUSE|EACCES|EPERM|ENOSPC|SQLITE_[A-Z_]+|ERR_[A-Z_]+)\b/);
    if (code) startupError = code[0];
    process.stderr.write(`[O-Agent Server] ${chunk}`);
  });

  child.once('error', (err) => console.error('[backend]', err));
  child.once('close', (code) => {
    if (backendChild !== child) return;
    backendChild = null;
    session.defaultSession.webRequest.onBeforeSendHeaders(null);
    if (isQuitting) return;
    if (starting) {
      startupError ||= '进程退出码 ' + code;
      return;
    }
    if (lastHealthyAt && Date.now() - lastHealthyAt > 60000) restartAttempts = 0;
    lastHealthyAt = 0;
    if (++restartAttempts > 5) return diagnose(Error('本地服务多次退出，退出码 ' + code));
    restartTimer = setTimeout(start, 1000 * restartAttempts);
  });

  return child;
}

function stopManagedBackend() {
  if (!backendChild) return;
  const child = backendChild;
  backendChild = null;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (err) => {
        if (err && child.exitCode === null) child.kill();
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch (error) {
    console.error('服务停止失败', error);
  }
}

function createTray() {
  const trayPath = path.join(__dirname, 'assets', 'tray.png');
  const icon = fs.existsSync(trayPath) ? nativeImage.createFromPath(trayPath) : nativeImage.createEmpty();

  tray = new Tray(icon);
  tray.setToolTip('O-Agent · 智能助手');

  const menu = Menu.buildFromTemplate([
    {
      label: '登录 Windows 时静默启动',
      type: 'checkbox',
      enabled: app.isPackaged && process.platform === 'win32',
      checked: app.getLoginItemSettings(loginArgs).openAtLogin,
      click(item) {
        app.setLoginItemSettings({ ...loginArgs, openAtLogin: item.checked });
        const actual = app.getLoginItemSettings(loginArgs).openAtLogin;
        if (item.checked !== actual) dialog.showErrorBox('登录启动', '系统未保存该设置，请检查启动应用权限。');
        item.checked = actual;
      },
    },
    {
      label: '检查更新 · ' + app.getVersion(),
      async click() {
        if (updatePending) return;
        updatePending = true;
        try {
          await checkForUpdate(app, dialog, async () => {
            const r = await fetch('http://127.0.0.1:' + backendPort + '/api/v2/health', {
              signal: AbortSignal.timeout(3000),
            });
            const health = await r.json();
            return health.ok && health.runtime?.status === 'online' && health.runtime.activeTaskIds?.length === 0;
          });
        } catch (err) {
          dialog.showErrorBox('更新未完成', String(err));
        } finally {
          updatePending = false;
        }
      },
    },
    {
      label: '打开 O-Agent',
      click: () => {
        if (diagnosticWindow) return diagnosticWindow.show();
        if (mainWindow) {
          showOnReady = true;
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: '打开数据目录',
      click: () => {
        void shell.openPath(getDataDir());
      },
    },
    { type: 'separator' },
    {
      label: '退出并停止后台服务',
      click: () => {
        isQuitting = true;
        stopManagedBackend();
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
  tray.on('click', () => {
    if (diagnosticWindow) return diagnosticWindow.show();
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        showOnReady = true;
        mainWindow.show();
        mainWindow.focus();
      }
    }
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
    backgroundColor: '#ffffff',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[O-Agent Desktop] Renderer gone:', details);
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
  const localOrigin = `http://127.0.0.1:${port}`;
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin === localOrigin) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  // Transparently attach per-launch Bearer token to local backend requests (100% seamless UX)
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: [`http://127.0.0.1:${port}/*`] },
    (details, callback) => {
      details.requestHeaders.Authorization = `Bearer ${backendToken}`;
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
      title: '选择 O-Agent 工作区文件夹',
      properties: ['openDirectory', 'createDirectory'],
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
      restartAttempts = 0;
      void start();
    }
  });
  diagnosticWindow.on('close', () => {
    if (!isQuitting) app.quit();
  });
  void diagnosticWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
}

async function start() {
  if (starting || isQuitting) return;
  starting = true;
  try {
    backendPort = await pickAvailablePort(backendPort);
    if (isQuitting) return;
    startupError = '';
    backendChild = startManagedBackend(backendPort);
    if (!(await waitForHealth(backendPort)) || !backendChild)
      throw Error(startupError || '服务启动或鉴权检查超时，请检查本地数据库和事件链。');
    lastHealthyAt = Date.now();
    if (!tray) createTray();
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
    if (!isQuitting) diagnose(error);
  } finally {
    starting = false;
  }
}

if (gotLock)
  app.whenReady().then(() => {
    registerIpcHandlers();
    return start();
  });

app.on('before-quit', () => {
  isQuitting = true;
  clearTimeout(restartTimer);
  stopManagedBackend();
});

app.on('window-all-closed', () => {
  // Keep serving until explicit tray exit.
});
