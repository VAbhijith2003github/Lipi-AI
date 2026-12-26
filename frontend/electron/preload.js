/**
 * electron/preload.js — Secure Bridge between Main & Renderer
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  getDesktopSession: () => ipcRenderer.invoke('desktop-session'),
  getUpdateStatus: () => ipcRenderer.invoke('updates:status'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  onUpdateStatus: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('updates:status', listener);
    return () => ipcRenderer.removeListener('updates:status', listener);
  },
  readPdfFile: async (filePath) => {
    return ipcRenderer.invoke('read-pdf-file', filePath);
  },
  getOpenFileArg: async () => {
    return ipcRenderer.invoke('get-open-file-arg');
  },
  openExternalUrl: async (url) => {
    return ipcRenderer.invoke('open-external-url', url);
  }
});
