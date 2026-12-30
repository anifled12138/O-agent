const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('oDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: () => ipcRenderer.invoke('desktop:pick-directory'),
  pickFile: (options) => ipcRenderer.invoke('desktop:pick-file', options),
  openPath: (targetPath) => ipcRenderer.invoke('desktop:open-path', targetPath),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  getInfo: () => ipcRenderer.invoke('desktop:info'),
  notify: (payload) => ipcRenderer.invoke('desktop:notify', payload),
  reportBootPhase: (phase, meta) => ipcRenderer.invoke('desktop:report-boot-phase', { phase, meta }),
  setTitleBarTheme: (payload) => ipcRenderer.invoke('desktop:set-titlebar-theme', payload),
});

// Forward only the command. The existing trusted picker supplies the path.
ipcRenderer.on('desktop:choose-workspace', () => {
  window.dispatchEvent(new Event('desktop:choose-workspace'));
});

ipcRenderer.on('desktop:focus-session', (_event, sessionId) => {
  if (typeof sessionId === 'string' && sessionId) {
    window.dispatchEvent(new CustomEvent('desktop:focus-session', { detail: { sessionId } }));
  }
});
