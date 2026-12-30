const { app, Tray, Menu, dialog, shell, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { checkForUpdate, checkOfflineUpdate } = require('./update.cjs');
const { runtimeStatus } = require('./supervisor.cjs');

function createTray({
  open,
  chooseWorkspace,
  dataDir,
  read,
  getActiveRuntimeVersion,
  runUpdate = checkForUpdate,
  applyHotRuntime,
  prepareQuit,
  notify,
}) {
  const loginArgs = { path: process.execPath, args: ['--silent'] };
  let updatePending = false;
  const trayPath = path.join(__dirname, 'assets', 'tray.png');
  const icon = fs.existsSync(trayPath) ? nativeImage.createFromPath(trayPath) : nativeImage.createEmpty();

  const tray = new Tray(icon);
  tray.on('click', open);

  async function check(offline) {
    if (updatePending) return;
    updatePending = true;
    try {
      if (offline) await checkOfflineUpdate(app, dialog);
      else {
        await runUpdate({
          force: true,
          app,
          dialog,
          idle: async () => runtimeStatus(await read()) === 'Online',
          prepareQuit,
          getActiveRuntimeVersion,
          applyHotRuntime,
          notify,
          silent: false,
        });
      }
    } catch (error) {
      dialog.showErrorBox('更新未完成', String(error));
    } finally {
      updatePending = false;
    }
  }

  let status;
  function display(next) {
    if (next === status) return;
    status = next;
    tray.setToolTip('O-Agent / ' + status);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '运行状态 / ' + status, enabled: false },
      { label: '打开工作台', click: open },
      { label: '切换工作区目录', enabled: status === 'Online', click: chooseWorkspace },
      { label: '打开数据目录', async click() {
        const error = await shell.openPath(dataDir);
        if (error) dialog.showErrorBox('无法打开数据目录', error);
      } },
      { type: 'separator' },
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
        label:
          '检查更新 / v' +
          (typeof getActiveRuntimeVersion === 'function' ? getActiveRuntimeVersion() : app.getVersion()),
        click: () => check(false),
      },
      { label: '检查离线更新校验', click: () => check(true) },
      { type: 'separator' },
      { label: '退出并停止后台服务', click: () => app.quit() },
    ]));
  }

  let timer;
  let generation = 0;
  return function updatePhase(phase) {
    const current = ++generation;
    clearTimeout(timer);
    if (phase === 'stopped') return tray.destroy();
    if (phase !== 'online') return display(phase === 'failed' ? 'Offline' : 'Restarting');
    async function poll() {
      try {
        const runtime = await read();
        if (generation === current) display(runtimeStatus(runtime));
      } catch (error) {
        if (generation !== current) return;
        console.warn('[tray]', error);
        display('Offline');
      }
      if (generation === current) timer = setTimeout(poll, 3000);
    }
    void poll();
  };
}

module.exports = { createTray };
