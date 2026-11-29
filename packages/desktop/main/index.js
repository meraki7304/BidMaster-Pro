const { app, BrowserWindow, ipcMain, dialog, shell, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const { BackendManager, isLocalUrl, normalizeApiBase } = require('./backendManager');

let mainWindow = null;
let ipcRegistered = false;
let isQuitting = false;

const backendManager = new BackendManager({ app });

function getConfigPath() {
  return path.join(app.getPath('userData'), 'desktop-config.json');
}

function sanitizePort(port, fallback = 8000) {
  const num = Number(port);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    return num;
  }
  return fallback;
}

function getDefaultConfig() {
  const envApiUrl = (process.env.BMP_API_URL || '').trim();
  if (envApiUrl && !isLocalUrl(envApiUrl)) {
    return {
      mode: 'remote',
      remoteApiUrl: normalizeApiBase(envApiUrl),
      localPort: 8000,
    };
  }
  return {
    mode: 'local',
    remoteApiUrl: '',
    localPort: 8000,
  };
}

function computeEffectiveApiBase(config) {
  const localPort = sanitizePort(config.localPort, 8000);
  if (config.mode === 'remote') {
    if (config.remoteApiUrl && config.remoteApiUrl.trim()) {
      return normalizeApiBase(config.remoteApiUrl);
    }
    const envApiUrl = (process.env.BMP_API_URL || '').trim();
    if (envApiUrl) {
      return normalizeApiBase(envApiUrl);
    }
    return `http://127.0.0.1:${localPort}/api`;
  }

  const envApiUrl = (process.env.BMP_API_URL || '').trim();
  if (envApiUrl && isLocalUrl(envApiUrl)) {
    return normalizeApiBase(envApiUrl);
  }
  return `http://127.0.0.1:${localPort}/api`;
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

  const normalized = { mode, remoteApiUrl, localPort };
  return {
    ...normalized,
    effectiveApiBase: computeEffectiveApiBase(normalized),
  };
}

function persistDesktopConfig(nextConfig) {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    mode: nextConfig.mode,
    remoteApiUrl: nextConfig.remoteApiUrl,
    localPort: nextConfig.localPort,
  };
  fs.writeFileSync(configPath, JSON.stringify(payload, null, 2), 'utf8');
  return {
    ...payload,
    effectiveApiBase: computeEffectiveApiBase(payload),
  };
}

function registerIpcHandlers() {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.on('config:getSync', (event) => {
    try {
      event.returnValue = loadDesktopConfig();
    } catch {
      const fallback = getDefaultConfig();
      event.returnValue = {
        ...fallback,
        effectiveApiBase: computeEffectiveApiBase(fallback),
      };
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

    const saved = persistDesktopConfig({ mode, remoteApiUrl, localPort });

    let backendStatus;
    if (saved.mode === 'remote') {
      backendStatus = await backendManager.switchToRemote(saved.effectiveApiBase);
    } else {
      const currentStatus = backendManager.getStatus();
      const needStart =
        current.mode !== 'local' ||
        current.localPort !== saved.localPort ||
        currentStatus.state === 'idle' ||
        currentStatus.state === 'stopped' ||
        currentStatus.state === 'error';

      if (needStart) {
        // 先停止旧的托管进程，再异步拉起本地后端，ensureStarted 会同步将状态置为 starting 供前端轮询
        await backendManager.stop();
        if (process.env.BMP_NO_AUTO_BACKEND !== '1') {
          backendManager.ensureStarted(saved.localPort).catch((err) => {
            console.error('[backend] 切换本地模式启动失败:', err);
          });
          backendStatus = backendManager.getStatus();
        } else {
          backendStatus = await backendManager.ensureStarted(saved.localPort);
        }
      } else {
        backendStatus = await backendManager.refreshStatus();
      }
    }

    return {
      ...saved,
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
    return backendManager.restart(config.localPort);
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
    await shell.openExternal(url);
    return { success: true };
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    titleBarStyle: 'hidden',
    frame: process.platform === 'darwin',
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  if (!app.isPackaged) {
    // 开发模式（electron . 直接运行）：加载 Vite 开发服务器
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    // 打包模式：以 file:// 加载静态产物。API 地址由 preload 通过 config:getSync 同步注入
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();

  const config = loadDesktopConfig();
  if (config.mode === 'local' && process.env.BMP_NO_AUTO_BACKEND !== '1') {
    backendManager.ensureStarted(config.localPort).catch((err) => {
      console.error('[backend] 本地后端自动启动失败:', err);
    });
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
