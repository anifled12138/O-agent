const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('oDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickDirectory: () => ipcRenderer.invoke('desktop:pick-directory'),
  openPath: (targetPath) => ipcRenderer.invoke('desktop:open-path', targetPath),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  getInfo: () => ipcRenderer.invoke('desktop:info'),
});
