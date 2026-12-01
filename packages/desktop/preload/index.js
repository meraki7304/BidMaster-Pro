const { contextBridge, ipcRenderer } = require('electron');

// 同步读取主进程持久化连接配置（desktop-config.json，默认本地单机模式），
// 确保打包产物（file://）与开发态在页面首次渲染前就拿到正确的 effectiveApiBase。
let initialConfig = null;
try {
  initialConfig = ipcRenderer.sendSync('config:getSync');
} catch {
  initialConfig = null;
}

const apiBase =
  (initialConfig && typeof initialConfig.effectiveApiBase === 'string' && initialConfig.effectiveApiBase) ||
  'http://127.0.0.1:8000/api';

contextBridge.exposeInMainWorld('__BMP_API_BASE__', apiBase);

contextBridge.exposeInMainWorld('electronAPI', {
  apiBase,
  platform: process.platform,
  getConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (data) => ipcRenderer.invoke('config:save', data),
  getBackendStatus: () => ipcRenderer.invoke('backend:status'),
  restartBackend: () => ipcRenderer.invoke('backend:restart'),
  onBackendStatusChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_, status) => callback(status);
    ipcRenderer.on('backend:status-change', handler);
    return () => ipcRenderer.removeListener('backend:status-change', handler);
  },
  selectFile: (options) => ipcRenderer.invoke('file:select', options),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  showDesktopNotification: (payload) => ipcRenderer.invoke('notification:show', payload),
  windowControls: {
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
    close: () => ipcRenderer.invoke('window:close'),
    isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
    onMaximizedChange: (callback) => {
      const handler = (_, isMaximized) => callback(Boolean(isMaximized));
      ipcRenderer.on('window:maximized-change', handler);
      return () => ipcRenderer.removeListener('window:maximized-change', handler);
    },
  },
});
