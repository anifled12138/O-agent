const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage, session } = require('electron');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');

// Avoid Chromium GPU/AppContainer sandbox crashes on restricted Windows environments
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('enable-smooth-scrolling');

let mainWindow = null;
let tray = null;
let backendChild = null;
let backendPort = 8787;
const backendToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let restartAttempts = 0;
let lastHealthyAt = 0;

// Enforce single desktop instance — exit immediately if another instance holds the lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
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
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v2/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function startManagedBackend(port) {
  const { cwd, serverEntry, webDistDir } = resolveRuntimePaths();
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`找不到本地服务入口：${serverEntry}\n请先运行 npm run build`);
  }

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
      HARNESS_RUNTIME_ID: `local_${os.hostname().toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
      HARNESS_RUNTIME_NAME: `${os.hostname()} (桌面端)`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stdout?.on('data', (chunk) => {
    process.stdout.write(`[O-Agent Server] ${chunk}`);
  });
  child.stderr?.on('data', (chunk) => {
    process.stderr.write(`[O-Agent Server] ${chunk}`);
  });

  child.on('exit', (code) => {
    backendChild = null;
    if (!isQuitting) {
      if (Date.now() - lastHealthyAt > 60_000) {
        restartAttempts = 0;
      }
      restartAttempts++;
      if (restartAttempts > 5) {
        dialog.showErrorBox(
          'O-Agent 后台服务异常',
          `本地后台服务连续重启失败（退出码 ${code}），请检查数据目录或重新启动应用。`,
        );
        return;
      }
      const delay = Math.min(1000 * restartAttempts, 8000);
      console.error(`[O-Agent Desktop] 后台服务意外退出 (code=${code})，${delay}ms 后自动重启...`);
      setTimeout(() => {
        if (!isQuitting) {
          try {
            backendChild = startManagedBackend(port);
            void waitForHealth(port, 10000).then((ok) => {
              if (ok) lastHealthyAt = Date.now();
            });
          } catch (err) {
            console.error('[O-Agent Desktop] 重启失败:', err);
          }
        }
      }, delay);
    }
  });

  return child;
}

function stopManagedBackend() {
  if (!backendChild) return;
  const child = backendChild;
  backendChild = null;
  try {
    if (process.platform === 'win32' && child.pid) {
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
}

function createTray() {
  const trayPath = path.join(__dirname, 'assets', 'tray.png');
  const icon = fs.existsSync(trayPath)
    ? nativeImage.createFromPath(trayPath)
    : nativeImage.createEmpty();

  tray = new Tray(icon);
  tray.setToolTip('O-Agent · 智能助手');

  const menu = Menu.buildFromTemplate([
    {
      label: '打开 O-Agent',
      click: () => {
        if (mainWindow) {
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
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

function createWindow(port) {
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
      sandbox: false,
    },
  });

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[O-Agent Desktop] Renderer gone:', details);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[O-Agent Desktop] Renderer loaded:', mainWindow?.webContents.getTitle());
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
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
    if (url.startsWith(localOrigin)) return;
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

  void mainWindow.loadURL(localOrigin);
}

function isTrustedIpcSender(event) {
  const senderUrl = event?.senderFrame?.url || '';
  return senderUrl.startsWith(`http://127.0.0.1:${backendPort}`);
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

if (gotLock) {
  app.whenReady().then(async () => {
    try {
      registerIpcHandlers();
      backendPort = await pickAvailablePort(8787);
      backendChild = startManagedBackend(backendPort);
      const healthy = await waitForHealth(backendPort, 15000);
      if (!healthy) {
        throw new Error(`本地服务在 15 秒内未就绪 (port ${backendPort})`);
      }
      lastHealthyAt = Date.now();
      createTray();
      createWindow(backendPort);
    } catch (err) {
      dialog.showErrorBox(
        'O-Agent 启动失败',
        err instanceof Error ? err.message : String(err),
      );
      isQuitting = true;
      stopManagedBackend();
      app.quit();
    }
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  stopManagedBackend();
});

app.on('window-all-closed', () => {
  // Stay alive in tray until explicit quit
});
