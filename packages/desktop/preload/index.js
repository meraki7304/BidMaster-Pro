const { contextBridge, ipcRenderer } = require('electron');

// 同步读取主进程持久化连接配置（desktop-config.json / 环境变量回退），
// 确保打包产物（file://）与开发态在页面首次渲染前就拿到正确的 effectiveApiBase。
let initialConfig = null;
try {
  initialConfig = ipcRenderer.sendSync('config:getSync');
} catch {
  initialConfig = null;
}

const envFallback =
  typeof process !== 'undefined' && process.env && process.env.BMP_API_URL
    ? process.env.BMP_API_URL
    : '';
const apiBase =
  (initialConfig && typeof initialConfig.effectiveApiBase === 'string' && initialConfig.effectiveApiBase) ||
  envFallback ||
  'http://127.0.0.1:8000/api';

contextBridge.exposeInMainWorld('__BMP_API_BASE__', apiBase);

contextBridge.exposeInMainWorld('electronAPI', {
  apiBase,
  getConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (data) => ipcRenderer.invoke('config:save', data),
  getBackendStatus: () => ipcRenderer.invoke('backend:status'),
  restartBackend: () => ipcRenderer.invoke('backend:restart'),
  selectFile: (options) => ipcRenderer.invoke('file:select', options),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  showDesktopNotification: (payload) => ipcRenderer.invoke('notification:show', payload),
  onMenuAction: (callback) => {
    const handler = (_, data) => callback(data);
    ipcRenderer.on('menu:action', handler);
    return () => ipcRenderer.removeListener('menu:action', handler);
  },
});
