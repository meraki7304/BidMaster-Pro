const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const {
  BackendManager,
  computeBrowserUrls,
  getLanIPv4Addresses,
  isReusableLocalStandaloneHealth,
  normalizeApiBase,
} = require('./backendManager');

let mainWindow = null;
let ipcRegistered = false;
let isQuitting = false;

const backendManager = new BackendManager({ app });

function getConfigPath() {
  return path.join(app.getPath('userData'), 'desktop-config.json');
}

function sanitizePort(port, fallback = 0) {
  if (port === '' || port === null || port === undefined) {
    return fallback;
  }
  const num = Number(port);
  if (Number.isInteger(num) && num >= 0 && num <= 65535) {
    return num;
  }
  return fallback;
}

function getExternalBackendPortFromEnv() {
  const num = Number(process.env.BMP_EXTERNAL_BACKEND_PORT);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    return num;
  }
  return null;
}

function getDefaultConfig() {
  return {
    mode: 'local',
    remoteApiUrl: '',
    // 0 表示自动获取随机空闲端口（避开 8000，不与本机 Docker/团队服务端冲突）
    localPort: 0,
    allowLanAccess: false,
  };
}

function computeEffectiveApiBase(config) {
  const localPort = resolveEffectiveLocalPort(config);
  if (config.mode === 'remote' && config.remoteApiUrl && config.remoteApiUrl.trim()) {
    return normalizeApiBase(config.remoteApiUrl);
  }
  return `http://127.0.0.1:${localPort}/api`;
}

function resolveEffectiveLocalPort(normalized) {
  const configured = sanitizePort(normalized.localPort, 0);
  if (normalized.mode === 'local') {
    if (process.env.BMP_NO_AUTO_BACKEND === '1') {
      const envPort = getExternalBackendPortFromEnv();
      if (envPort) {
        return envPort;
      }
    }
    if (
      backendManager.mode === 'local' &&
      backendManager.configuredPort === configured &&
      Number.isInteger(backendManager.port) &&
      backendManager.port >= 1 &&
      backendManager.port <= 65535
    ) {
      return backendManager.port;
    }
  }
  return configured > 0 ? configured : 8000;
}

function decorateDesktopConfig(normalized) {
  const lanAddresses = getLanIPv4Addresses();
  const activePort = resolveEffectiveLocalPort(normalized);
  const effectiveApiBase =
    normalized.mode === 'remote' && normalized.remoteApiUrl && normalized.remoteApiUrl.trim()
      ? normalizeApiBase(normalized.remoteApiUrl)
      : `http://127.0.0.1:${activePort}/api`;
  const configured = sanitizePort(normalized.localPort, 0);
  const fallbackReason =
    normalized.mode === 'local'
      ? (backendManager.configuredPort === configured ? backendManager.portFallbackReason : null) ||
        (process.env.BMP_NO_AUTO_BACKEND === '1'
          ? (process.env.BMP_PORT_FALLBACK_REASON || '').trim() || null
          : null)
      : null;
  return {
    ...normalized,
    activePort,
    effectiveApiBase,
    listenHost: normalized.allowLanAccess ? '0.0.0.0' : '127.0.0.1',
    portFallbackReason: fallbackReason,
    lanAddresses,
    browserUrls: computeBrowserUrls(activePort, normalized.allowLanAccess, lanAddresses),
  };
}

function loadDesktopConfig() {
  const defaults = getDefaultConfig();
  const configPath = getConfigPath();
  let stored = {};

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        stored = parsed;
      }
    }
  } catch (err) {
    console.warn('[desktop-config] 读取配置失败，使用默认值:', err);
  }

  const mode = stored.mode === 'remote' ? 'remote' : stored.mode === 'local' ? 'local' : defaults.mode;
  const remoteApiUrl =
    typeof stored.remoteApiUrl === 'string' ? stored.remoteApiUrl.trim() : defaults.remoteApiUrl;
  const localPort = sanitizePort(stored.localPort, defaults.localPort);
  const allowLanAccess =
    typeof stored.allowLanAccess === 'boolean' ? stored.allowLanAccess : defaults.allowLanAccess;

  return decorateDesktopConfig({ mode, remoteApiUrl, localPort, allowLanAccess });
}

function persistDesktopConfig(nextConfig) {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    mode: nextConfig.mode,
    remoteApiUrl: nextConfig.remoteApiUrl,
    localPort: nextConfig.localPort,
    allowLanAccess: Boolean(nextConfig.allowLanAccess),
  };
  fs.writeFileSync(configPath, JSON.stringify(payload, null, 2), 'utf8');
  return decorateDesktopConfig(payload);
}

function broadcastWindowMaximizedState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('window:maximized-change', win.isMaximized() || win.isFullScreen());
  } catch {
    // 忽略窗口已销毁时的发送异常
  }
}

function registerIpcHandlers() {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.on('config:getSync', (event) => {
    try {
      event.returnValue = loadDesktopConfig();
    } catch {
      event.returnValue = decorateDesktopConfig(getDefaultConfig());
    }
  });

  ipcMain.handle('config:load', async () => {
    return loadDesktopConfig();
  });

  ipcMain.handle('config:save', async (_event, incoming) => {
    const current = loadDesktopConfig();
    const data = incoming && typeof incoming === 'object' ? incoming : {};
    const mode = data.mode === 'remote' ? 'remote' : data.mode === 'local' ? 'local' : current.mode;
    const rawRemote =
      typeof data.remoteApiUrl === 'string' ? data.remoteApiUrl.trim() : current.remoteApiUrl;
    const remoteApiUrl = mode === 'remote' && rawRemote ? normalizeApiBase(rawRemote) : rawRemote;
    const localPort = sanitizePort(data.localPort ?? current.localPort, current.localPort);
    const allowLanAccess =
      typeof data.allowLanAccess === 'boolean' ? data.allowLanAccess : current.allowLanAccess;

    const saved = persistDesktopConfig({ mode, remoteApiUrl, localPort, allowLanAccess });

    let backendStatus;
    if (saved.mode === 'remote') {
      backendStatus = await backendManager.switchToRemote(saved.effectiveApiBase);
    } else {
      const currentStatus = backendManager.getStatus();
      const nonStandaloneExternal =
        process.env.BMP_NO_AUTO_BACKEND !== '1' &&
        currentStatus.state === 'external' &&
        !isReusableLocalStandaloneHealth(currentStatus.health);
      const needStart =
        current.mode !== 'local' ||
        current.localPort !== saved.localPort ||
        current.allowLanAccess !== saved.allowLanAccess ||
        nonStandaloneExternal ||
        currentStatus.state === 'idle' ||
        currentStatus.state === 'stopped' ||
        currentStatus.state === 'error';

      if (needStart) {
        // 先停止旧的托管进程，预检端口避让（如 8000 被本机 Docker PostgreSQL 占用则自动切至空闲端口），
        // 再异步拉起本地单机 SQLite 后端，确保返回给前端的 effectiveApiBase 立即指向真实单机端口
        await backendManager.stop();
        if (process.env.BMP_NO_AUTO_BACKEND !== '1') {
          let resolvedTarget = null;
          try {
            resolvedTarget = await backendManager.resolveLocalTarget(saved.localPort, saved.listenHost);
          } catch (err) {
            console.warn('[backend] 本地端口预检失败，回退默认启动:', err);
          }
          backendManager
            .ensureStarted(saved.localPort, {
              allowLanAccess: saved.allowLanAccess,
              resolvedTarget,
            })
            .catch((err) => {
              console.error('[backend] 切换本地模式启动失败:', err);
            });
          backendStatus = backendManager.getStatus();
        } else {
          const targetPort = getExternalBackendPortFromEnv() || saved.localPort;
          backendStatus = await backendManager.ensureStarted(targetPort, {
            allowLanAccess: saved.allowLanAccess,
          });
        }
      } else {
        backendStatus = await backendManager.refreshStatus();
      }
    }

    const refreshed = decorateDesktopConfig({
      mode: saved.mode,
      remoteApiUrl: saved.remoteApiUrl,
      localPort: saved.localPort,
      allowLanAccess: saved.allowLanAccess,
    });

    return {
      ...refreshed,
      backendStatus,
    };
  });

  ipcMain.handle('backend:status', async () => {
    return backendManager.refreshStatus();
  });

  ipcMain.handle('backend:restart', async () => {
    const config = loadDesktopConfig();
    if (config.mode !== 'local') {
      return backendManager.switchToRemote(config.effectiveApiBase);
    }
    return backendManager.restart(config.localPort, { allowLanAccess: config.allowLanAccess });
  });

  ipcMain.handle('window:minimize', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win && !win.isDestroyed()) {
      win.minimize();
    }
    return { success: true };
  });

  ipcMain.handle('window:toggleMaximize', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) {
      return { isMaximized: false };
    }
    if (win.isFullScreen()) {
      win.setFullScreen(false);
    } else if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
    return { isMaximized: win.isMaximized() || win.isFullScreen() };
  });

  ipcMain.handle('window:close', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win && !win.isDestroyed()) {
      win.close();
    }
    return { success: true };
  });

  ipcMain.handle('window:isMaximized', () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (!win || win.isDestroyed()) {
      return false;
    }
    return win.isMaximized() || win.isFullScreen();
  });

  ipcMain.handle('file:select', async (_event, options) => {
    const dialogOptions = {
      properties: ['openFile'],
      ...(options && typeof options === 'object' ? options : {}),
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    return {
      canceled: result.canceled,
      filePaths: result.filePaths || [],
      filePath: result.filePaths && result.filePaths.length > 0 ? result.filePaths[0] : null,
    };
  });

  ipcMain.handle('shell:openExternal', async (_event, rawUrl) => {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!/^https?:\/\//i.test(url)) {
      return { success: false, error: '仅支持打开 http/https 链接' };
    }
    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : '打开外部链接失败',
      };
    }
  });

  ipcMain.handle('notification:show', async (_event, payload) => {
    try {
      const data = payload && typeof payload === 'object' ? payload : {};
      const title =
        typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'BidMaster Pro';
      const body = typeof data.body === 'string' ? data.body.trim() : '';
      if (!Notification.isSupported()) {
        return { success: false, error: '当前系统不支持原生桌面通知' };
      }
      const notification = new Notification({
        title: title.slice(0, 120),
        body: body.slice(0, 300),
        silent: Boolean(data.silent),
      });
      notification.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) {
            mainWindow.restore();
          }
          mainWindow.show();
          mainWindow.focus();
        }
      });
      notification.show();
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

function resolveWindowIcon() {
  const candidates = [
    path.join(__dirname, '../build/icon.png'),
    path.join(__dirname, '../logo.png'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function isAllowedAppNavigationUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  if (!app.isPackaged) {
    const vitePortNum = Number(process.env.BMP_VITE_PORT);
    const vitePort =
      Number.isInteger(vitePortNum) && vitePortNum >= 1 && vitePortNum <= 65535 ? vitePortNum : 5173;
    return (
      targetUrl.startsWith(`http://localhost:${vitePort}`) ||
      targetUrl.startsWith(`http://127.0.0.1:${vitePort}`)
    );
  }
  const distRoot = path.resolve(__dirname, '../dist');
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'file:') return false;
    const resolved = path.resolve(fileURLToPath(parsed));
    return resolved === distRoot || resolved.startsWith(distRoot + path.sep);
  } catch {
    return false;
  }
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  const windowIcon = resolveWindowIcon();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    ...(isMac
      ? { titleBarStyle: 'hiddenInset', frame: true }
      : { frame: false }),
  });

  mainWindow.on('maximize', () => broadcastWindowMaximizedState(mainWindow));
  mainWindow.on('unmaximize', () => broadcastWindowMaximizedState(mainWindow));
  mainWindow.on('enter-full-screen', () => broadcastWindowMaximizedState(mainWindow));
  mainWindow.on('leave-full-screen', () => broadcastWindowMaximizedState(mainWindow));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((err) => {
        console.warn('[desktop] 打开外部链接失败:', err);
      });
    }
    return { action: 'deny' };
  });

  // 拦截主窗口外部跳转与拖拽文件导航，防止无边框窗口跳出应用后无法返回
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedAppNavigationUrl(targetUrl)) {
      return;
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(targetUrl)) {
      shell.openExternal(targetUrl).catch((err) => {
        console.warn('[desktop] 拦截导航后打开外部链接失败:', err);
      });
    }
  });

  if (!app.isPackaged) {
    // 开发模式（electron . 直接运行）：加载 Vite 开发服务器（按需使用 Ctrl+Shift+I 打开 DevTools）
    const vitePortNum = Number(process.env.BMP_VITE_PORT);
    const vitePort = Number.isInteger(vitePortNum) && vitePortNum >= 1 && vitePortNum <= 65535 ? vitePortNum : 5173;
    mainWindow.loadURL(`http://localhost:${vitePort}`);
  } else {
    // 打包模式：以 file:// 加载静态产物。API 地址由 preload 通过 config:getSync 同步注入
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

backendManager.onStatusChange((status) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('backend:status-change', status);
    } catch {
      // 忽略窗口销毁期间的推送异常
    }
  }
});

// 单实例锁：二次双击图标时直接聚焦已有主窗口并退出新实例，防止同时拉起双后端锁死本地 SQLite
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      focusMainWindow();
    } else if (app.isReady()) {
      createWindow();
    }
  });

  app.whenReady().then(async () => {
    registerIpcHandlers();

    const config = loadDesktopConfig();
    if (config.mode === 'local') {
      if (process.env.BMP_NO_AUTO_BACKEND !== '1') {
        // 在创建窗口前完成毫秒级本地端口分配/预检（默认随机空闲端口，完全避开 8000 Docker 服务端），
        // 确保 preload 注入的 __BMP_API_BASE__ 第一时间指向真实的本地 SQLite 端口，避免首屏误打到 Docker 触发 401
        let resolvedTarget = null;
        try {
          resolvedTarget = await backendManager.resolveLocalTarget(config.localPort, config.listenHost);
        } catch (err) {
          console.warn('[backend] 启动前本地端口预检失败，回退默认端口:', err);
        }
        backendManager
          .ensureStarted(config.localPort, {
            allowLanAccess: config.allowLanAccess,
            resolvedTarget,
          })
          .catch((err) => {
            console.error('[backend] 本地后端自动启动失败:', err);
          });
      } else {
        const externalPort = getExternalBackendPortFromEnv() || (config.localPort > 0 ? config.localPort : 8000);
        backendManager.configuredPort = config.localPort;
        backendManager.port = externalPort;
        backendManager.host = config.listenHost;
        backendManager.allowLanAccess = config.allowLanAccess;
        backendManager.portFallbackReason = (process.env.BMP_PORT_FALLBACK_REASON || '').trim() || null;
        backendManager.apiBase = `http://127.0.0.1:${externalPort}/api`;
        backendManager.webDistDir = backendManager.resolveWebDistDir();
      }
    } else if (config.mode === 'remote') {
      backendManager.switchToRemote(config.effectiveApiBase).catch(() => {});
    }

    createWindow();
  });

  app.on('before-quit', (event) => {
    if (backendManager.hasManagedProcess() && !isQuitting) {
      event.preventDefault();
      isQuitting = true;
      backendManager.stop().finally(() => {
        app.quit();
      });
    }
  });

  app.on('will-quit', () => {
    backendManager.stopSync();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (mainWindow === null) {
      createWindow();
    }
  });
}
