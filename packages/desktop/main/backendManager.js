const { spawn, execFile, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const LOCAL_PREFLIGHT_TIMEOUT_MS = 800;
const STARTUP_MAX_WAIT_MS = 25000;
const STARTUP_POLL_INTERVAL_MS = 500;
const MAX_RECENT_LOGS = 50;

/**
 * 判断外部健康检查响应是否属于可复用的本地单机 SQLite 免登录后端。
 * 若该端口运行的是 PostgreSQL 团队服务端或开启了登录鉴权的服务（如本机 Docker），
 * 返回 false，避免单机客户端错误复用服务端。
 * @param {any} healthData
 * @returns {boolean}
 */
function isReusableLocalStandaloneHealth(healthData) {
  if (!healthData || typeof healthData !== 'object') return false;
  if (healthData.app && healthData.app !== 'BidMaster Pro') return false;
  const dbType = String(healthData.db_type || '').trim().toLowerCase();
  if (dbType !== 'sqlite' && dbType !== 'sqlite3') return false;
  if (healthData.auth_required === true) return false;
  return true;
}

/**
 * 检查指定 host:port 当前是否可被本机 TCP 独占监听。
 * @param {number} port
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
function checkTcpPortBindable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    server.unref();
    server.once('error', () => {
      finish(false);
    });
    server.once('listening', () => {
      server.close(() => finish(true));
    });
    try {
      server.listen({ port, host, exclusive: true });
    } catch {
      finish(false);
    }
  });
}

/**
 * 检查本机指定端口是否已有监听进程可连通（同时探测 IPv4 127.0.0.1 与 IPv6 ::1，
 * 兼容 Windows Docker Desktop / WSL2 仅在 IPv6 或非独占地址上转发端口的情况）。
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
function checkTcpPortReachable(port, timeoutMs = 250) {
  const probeHost = (host) =>
    new Promise((resolve) => {
      const socket = net.createConnection({ port, host });
      let settled = false;
      const finish = (reachable) => {
        if (!settled) {
          settled = true;
          socket.destroy();
          resolve(reachable);
        }
      };
      socket.setTimeout(timeoutMs, () => finish(false));
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });

  return Promise.all([probeHost('127.0.0.1'), probeHost('::1')]).then(
    ([v4, v6]) => Boolean(v4 || v6)
  );
}

/**
 * 检查目标本地端口在给定监听模式下是否完全空闲。
 * 先做环回连接探测，再同时检查 127.0.0.1 与 0.0.0.0 绑定，避免 Windows 下 Docker/WSL 端口冲突。
 * @param {number} port
 * @param {string} [listenHost]
 * @returns {Promise<boolean>}
 */
async function isLocalPortFree(port, listenHost = '127.0.0.1') {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  if (await checkTcpPortReachable(port)) return false;
  const loopbackFree = await checkTcpPortBindable(port, '127.0.0.1');
  if (!loopbackFree) return false;
  if (listenHost === '0.0.0.0') {
    const allIfacesFree = await checkTcpPortBindable(port, '0.0.0.0');
    if (!allIfacesFree) return false;
  }
  return true;
}

/**
 * 由操作系统直接分配一个随机空闲本地 TCP 端口（默认避开 8000 等常用服务端端口）。
 * @param {string} [listenHost]
 * @returns {Promise<number>}
 */
async function allocateRandomFreePort(listenHost = '127.0.0.1') {
  const bindHost = listenHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once('error', reject);
      server.listen({ port: 0, host: bindHost }, () => {
        const addr = server.address();
        const chosen = typeof addr === 'object' && addr ? addr.port : 0;
        server.close(() => resolve(chosen));
      });
    });
    if (candidate >= 1024 && candidate !== 8000 && (await isLocalPortFree(candidate, listenHost))) {
      return candidate;
    }
  }
  return findAvailableLocalPort(18000, listenHost);
}

/**
 * 从 startPort 起按序查找一个空闲本地 TCP 端口；若范围内都被占用则交由操作系统分配随机端口。
 * @param {number} startPort
 * @param {string} [listenHost]
 * @param {number} [maxOffsets]
 * @returns {Promise<number>}
 */
async function findAvailableLocalPort(startPort, listenHost = '127.0.0.1', maxOffsets = 50) {
  const base = Number.isInteger(Number(startPort)) && Number(startPort) >= 1024 ? Number(startPort) : 18000;
  for (let offset = 0; offset < maxOffsets; offset += 1) {
    const candidate = base + offset;
    if (candidate > 65535) break;
    if (await isLocalPortFree(candidate, listenHost)) {
      return candidate;
    }
  }
  return allocateRandomFreePort(listenHost);
}

/**
 * 解析本地后端监听地址：仅允许 127.0.0.1（本机）或 0.0.0.0（局域网可见）。
 * @param {string | { allowLanAccess?: boolean, host?: string } | undefined} hostOrOptions
 * @returns {'127.0.0.1' | '0.0.0.0'}
 */
function normalizeListenHost(hostOrOptions) {
  if (typeof hostOrOptions === 'string') {
    return hostOrOptions.trim() === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  }
  if (hostOrOptions && typeof hostOrOptions === 'object') {
    if (hostOrOptions.allowLanAccess === true) {
      return '0.0.0.0';
    }
    if (typeof hostOrOptions.host === 'string' && hostOrOptions.host.trim() === '0.0.0.0') {
      return '0.0.0.0';
    }
  }
  return '127.0.0.1';
}

/**
 * 判断路径是否位于 Electron .asar 虚拟归档内（不包含 .asar.unpacked 真实目录）。
 * Python / FastAPI 子进程无法直接读取 .asar 内文件，必须排除此类路径。
 * @param {string} targetPath
 * @returns {boolean}
 */
function isInsideAsarArchive(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  return /\.asar([\\/]|$)/i.test(targetPath);
}

/**
 * 定位可供 FastAPI 同源托管的真实 Web 静态产物目录（包含 index.html 且不在 .asar 内）。
 * @param {{ repoRoot?: string, resourcesPath?: string, desktopDir?: string, envWebDistDir?: string }} [options]
 * @returns {string | null}
 */
function resolveWebDistDir(options = {}) {
  const candidates = [];
  const envDir =
    typeof options.envWebDistDir === 'string'
      ? options.envWebDistDir.trim()
      : (process.env.BMP_WEB_DIST_DIR || '').trim();
  if (envDir) {
    candidates.push(path.resolve(envDir));
  }

  const resourcesPath =
    typeof options.resourcesPath === 'string' ? options.resourcesPath : process.resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'app.asar.unpacked', 'dist'));
    candidates.push(path.join(resourcesPath, 'web_dist'));
  }

  const desktopDir = options.desktopDir || path.resolve(__dirname, '..');
  if (desktopDir) {
    candidates.push(path.join(desktopDir, 'dist'));
  }

  const repoRoot = options.repoRoot || path.resolve(__dirname, '../../..');
  if (repoRoot) {
    candidates.push(path.join(repoRoot, 'packages', 'desktop', 'dist'));
    candidates.push(path.join(repoRoot, 'web_dist'));
  }

  const seen = new Set();
  for (const rawCandidate of candidates) {
    const candidate = path.resolve(rawCandidate);
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isInsideAsarArchive(candidate)) continue;
    try {
      const indexFile = path.join(candidate, 'index.html');
      if (fs.existsSync(indexFile) && fs.statSync(indexFile).isFile()) {
        return candidate;
      }
    } catch {
      // 忽略无权限或无效目录
    }
  }
  return null;
}

/**
 * 判断 IPv4 地址是否属于 RFC1918 常见局域网私有网段（排序优先展示）。
 * @param {string} ip
 * @returns {number}
 */
function getLanIpPriority(ip) {
  if (/^192\.168\./.test(ip)) return 0;
  if (/^10\./.test(ip)) return 1;
  const match172 = /^172\.(\d+)\./.exec(ip);
  if (match172) {
    const second = Number(match172[1]);
    if (second >= 16 && second <= 31) return 2;
  }
  return 3;
}

/**
 * 获取本机可用的非环回局域网 IPv4 地址列表（已过滤 127.* 与 169.254.*）。
 * @param {Record<string, os.NetworkInterfaceInfo[] | undefined>} [networkInterfaces]
 * @returns {string[]}
 */
function getLanIPv4Addresses(networkInterfaces) {
  let ifaces;
  try {
    ifaces = networkInterfaces || os.networkInterfaces();
  } catch {
    return [];
  }
  if (!ifaces || typeof ifaces !== 'object') return [];

  const found = new Set();
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const info of entries) {
      if (!info || info.internal) continue;
      const isIPv4 = info.family === 'IPv4' || info.family === 4;
      if (!isIPv4) continue;
      const addr = typeof info.address === 'string' ? info.address.trim() : '';
      if (!addr || addr.startsWith('127.') || addr.startsWith('169.254.')) continue;
      found.add(addr);
    }
  }

  return Array.from(found).sort((a, b) => {
    const diff = getLanIpPriority(a) - getLanIpPriority(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

/**
 * 组装本地与局域网浏览器访问地址列表。
 * @param {number} localPort
 * @param {boolean} allowLanAccess
 * @param {string[]} [lanAddresses]
 * @returns {{ local: string, lan: string[] }}
 */
function computeBrowserUrls(localPort, allowLanAccess, lanAddresses = []) {
  const port = Number.isInteger(Number(localPort)) && Number(localPort) >= 1 && Number(localPort) <= 65535
    ? Number(localPort)
    : 8000;
  const local = `http://127.0.0.1:${port}`;
  const lan = allowLanAccess
    ? (Array.isArray(lanAddresses) ? lanAddresses : []).map((ip) => `http://${ip}:${port}`)
    : [];
  return { local, lan };
}

/**
 * 判断地址是否指向本机环回地址。
 * @param {string} rawUrl
 * @returns {boolean}
 */
function isLocalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('/')) return true;
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(withProto);
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 规范化后端 API 基址：确保带协议前缀且以 /api 结尾。
 * 例如 "http://192.168.1.10:8000" -> "http://192.168.1.10:8000/api"
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeApiBase(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) {
    return trimmed.replace(/\/+$/, '') || '/api';
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `http://${trimmed}`;
  }
  trimmed = trimmed.replace(/\/+$/, '');
  if (!/\/api$/i.test(trimmed)) {
    trimmed = `${trimmed}/api`;
  }
  return trimmed;
}

/**
 * 检查 .env 文件中是否显式配置了指定键（非注释且值非空）。
 * @param {string} envFilePath
 * @param {string[]} keys
 * @returns {boolean}
 */
function hasEnvKeyInDotEnv(envFilePath, keys) {
  try {
    if (!fs.existsSync(envFilePath)) return false;
    const content = fs.readFileSync(envFilePath, 'utf8');
    const keySet = new Set(keys);
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = cleaned.slice(0, eqIdx).trim();
      if (!keySet.has(k)) continue;
      let v = cleaned.slice(eqIdx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1).trim();
      }
      if (v.length > 0) return true;
    }
  } catch {
    // 忽略 .env 读取错误
  }
  return false;
}

/**
 * 探测指定端口或基址的 /api/health。
 * @param {number|string} portOrBaseUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, statusCode?: number, data?: object, error?: string }>}
 */
function probeHealth(portOrBaseUrl, timeoutMs = HEALTH_PROBE_TIMEOUT_MS) {
  const healthUrl =
    typeof portOrBaseUrl === 'number'
      ? `http://127.0.0.1:${portOrBaseUrl}/api/health`
      : `${normalizeApiBase(portOrBaseUrl)}/health`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    let parsed;
    try {
      parsed = new URL(healthUrl);
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.get(
      parsed,
      { timeout: timeoutMs, headers: { Accept: 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const statusCode = res.statusCode || 0;
          let data = null;
          try {
            data = JSON.parse(body);
          } catch {
            data = null;
          }
          if (statusCode >= 200 && statusCode < 300) {
            finish({ ok: true, statusCode, data });
          } else {
            finish({ ok: false, statusCode, data, error: `HTTP ${statusCode}` });
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('健康检查超时'));
    });

    req.on('error', (err) => {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class BackendManager {
  /**
   * @param {{ app: import('electron').App, repoRoot?: string, resourcesPath?: string }} options
   */
  constructor({ app, repoRoot, resourcesPath }) {
    this.app = app;
    this.repoRoot = repoRoot || path.resolve(__dirname, '../../..');
    this.resourcesPath = resourcesPath;
    this.state = 'idle'; // 'idle' | 'starting' | 'running' | 'external' | 'stopped' | 'error'
    this.mode = 'local';
    this.host = '127.0.0.1';
    this.allowLanAccess = false;
    this.configuredPort = 0;
    this.port = 8000;
    this.portFallbackReason = null;
    this.apiBase = 'http://127.0.0.1:8000/api';
    this.webDistDir = null;
    this.child = null;
    this.pid = null;
    this.managed = false;
    this.source = 'none'; // 'bundled' | 'venv' | 'env-python' | 'system-python' | 'external' | 'remote' | 'none'
    this.health = null;
    this.error = null;
    this.recentLogs = [];
    this.generation = 0;
    this.startPromise = null;
    this._statusListeners = new Set();
  }

  onStatusChange(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    this._statusListeners.add(listener);
    return () => {
      this._statusListeners.delete(listener);
    };
  }

  _notifyStatus() {
    if (!this._statusListeners || this._statusListeners.size === 0) return;
    const snapshot = this.getStatus();
    for (const listener of this._statusListeners) {
      try {
        listener(snapshot);
      } catch {
        // 忽略单个监听异常，避免影响后端主生命周期
      }
    }
  }

  hasManagedProcess() {
    return Boolean(this.managed && this.child && this.child.pid && this.child.exitCode === null);
  }

  getStatus() {
    const lanAddresses = getLanIPv4Addresses();
    return {
      state: this.state,
      mode: this.mode,
      host: this.host,
      allowLanAccess: this.allowLanAccess,
      configuredPort: this.configuredPort,
      port: this.port,
      portFallbackReason: this.portFallbackReason,
      apiBase: this.apiBase,
      webHosted: Boolean(this.webDistDir),
      lanAddresses,
      browserUrls: computeBrowserUrls(this.port, this.allowLanAccess, lanAddresses),
      pid: this.pid,
      managed: this.managed,
      source: this.source,
      health: this.health,
      error: this.error,
      recentLogs: this.recentLogs.slice(-20),
    };
  }

  _appendLog(prefix, chunk) {
    const text = String(chunk || '').replace(/\r\n/g, '\n');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.recentLogs.push(`${prefix}${trimmed}`);
      if (this.recentLogs.length > MAX_RECENT_LOGS) {
        this.recentLogs.shift();
      }
    }
  }

  /**
   * 定位当前环境下可供后端同源托管的 Web 前端静态目录。
   * @returns {string | null}
   */
  resolveWebDistDir() {
    return resolveWebDistDir({
      repoRoot: this.repoRoot,
      resourcesPath: this.resourcesPath ?? process.resourcesPath,
    });
  }

  /**
   * 按优先级查找本地后端可执行文件或仓库 Python 解释器。
   * 1) 打包内置可执行文件 resources/backend/bidmaster-server(.exe)
   * 2) 仓库根下的 .venv / BMP_PYTHON_PATH / 系统 python（需存在 services/main.py）
   * @param {number} localPort
   * @param {string | { allowLanAccess?: boolean, host?: string }} [listenHostOrOptions]
   */
  resolveLaunchCommand(localPort, listenHostOrOptions) {
    const listenHost =
      listenHostOrOptions !== undefined ? normalizeListenHost(listenHostOrOptions) : this.host;
    const binName = process.platform === 'win32' ? 'bidmaster-server.exe' : 'bidmaster-server';
    const effectiveResourcesPath = this.resourcesPath ?? process.resourcesPath;

    if (effectiveResourcesPath) {
      const bundledCandidates = [
        path.join(effectiveResourcesPath, 'backend', binName),
        path.join(effectiveResourcesPath, 'backend', 'bidmaster-server', binName),
      ];
      for (const candidate of bundledCandidates) {
        if (fs.existsSync(candidate)) {
          return {
            source: 'bundled',
            command: candidate,
            args: ['--host', listenHost, '--port', String(localPort)],
            cwd: this.app.getPath('userData'),
          };
        }
      }
    }

    const mainPy = path.join(this.repoRoot, 'services', 'main.py');
    if (fs.existsSync(mainPy)) {
      const uvicornArgs = [
        '-m',
        'uvicorn',
        'services.main:app',
        '--host',
        listenHost,
        '--port',
        String(localPort),
      ];

      const venvPython = path.join(
        this.repoRoot,
        '.venv',
        process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python')
      );
      if (fs.existsSync(venvPython)) {
        return {
          source: 'venv',
          command: venvPython,
          args: uvicornArgs,
          cwd: this.repoRoot,
        };
      }

      const envPython = (process.env.BMP_PYTHON_PATH || '').trim();
      if (envPython) {
        const looksLikePath = envPython.includes(path.sep) || envPython.includes('/');
        if (!looksLikePath || fs.existsSync(envPython)) {
          return {
            source: 'env-python',
            command: envPython,
            args: uvicornArgs,
            cwd: this.repoRoot,
          };
        }
      }

      return {
        source: 'system-python',
        command: process.platform === 'win32' ? 'python' : 'python3',
        args: uvicornArgs,
        cwd: this.repoRoot,
      };
    }

    return null;
  }

  /**
   * 构建子进程环境变量：打包态全部写入 userData，开发态缺省注入 SQLite，
   * 并自动注入真实文件系统上的 BMP_WEB_DIST_DIR 以支持浏览器访问。
   * @param {number} localPort
   * @param {string | { allowLanAccess?: boolean, host?: string }} [listenHostOrOptions]
   * @returns {NodeJS.ProcessEnv}
   */
  buildChildEnv(localPort, listenHostOrOptions) {
    const listenHost =
      listenHostOrOptions !== undefined ? normalizeListenHost(listenHostOrOptions) : this.host;
    const env = {
      ...process.env,
      BMP_HOST: listenHost,
      BMP_PORT: String(localPort),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    };

    const webDistDir = this.resolveWebDistDir();
    this.webDistDir = webDistDir;
    if (webDistDir && !(env.BMP_WEB_DIST_DIR || '').trim()) {
      env.BMP_WEB_DIST_DIR = webDistDir;
    }

    if (this.app.isPackaged) {
      const userData = this.app.getPath('userData');
      const dataDir = path.join(userData, 'data');
      const chromaDir = path.join(userData, 'chroma_db');
      const projectsRoot = path.join(userData, 'projects');
      const uploadsDir = path.join(userData, 'uploads');
      const exportsDir = path.join(userData, 'exports');
      const checkpointsDir = path.join(userData, 'checkpoints');

      for (const dir of [
        userData,
        dataDir,
        chromaDir,
        projectsRoot,
        uploadsDir,
        exportsDir,
        checkpointsDir,
      ]) {
        try {
          fs.mkdirSync(dir, { recursive: true });
        } catch {
          // 忽略目录已存在或权限异常，由后端报告详细错误
        }
      }

      env.BMP_DB_TYPE = 'sqlite';
      env.BMP_AUTH_ENABLED = 'false';
      env.BMP_DATA_DIR = userData;
    } else {
      // 桌面端「本地单机模式」拉起的托管后端始终使用 SQLite 免登录，避免被仓库 .env 里的团队 PostgreSQL 配置覆盖
      env.BMP_DB_TYPE = 'sqlite';
      env.BMP_AUTH_ENABLED = 'false';
    }

    if (env.BMP_DATABASE_URL && !String(env.BMP_DATABASE_URL).trim().toLowerCase().startsWith('sqlite')) {
      env.BMP_DATABASE_URL = '';
    }

    return env;
  }

  /**
   * 预检目标本地端口：
   * - 当 localPort === 0（默认随机模式）时，直接分配一个随机空闲本地端口，完全不探测 8000；
   * - 当 localPort 为固定端口（1-65535）时，仅复用可确认是本地单机 SQLite 免登录的既有服务；
   *   若该端口已被 PostgreSQL 团队服务端（如本机 Docker）、开启鉴权的服务或其他程序占用，
   *   自动顺延寻找空闲本地端口以拉起真正的单机 SQLite 后端。
   * @param {number} [localPort]
   * @param {string | { allowLanAccess?: boolean, host?: string }} [listenHostOrOptions]
   * @param {{ allowAutoFallback?: boolean, probeTimeoutMs?: number }} [extra]
   * @returns {Promise<{ configuredPort: number, port: number, reuseExisting: boolean, existingHealth: object | null, portFallbackReason: string | null }>}
   */
  async resolveLocalTarget(localPort = 0, listenHostOrOptions, extra = {}) {
    const rawNum = Number(localPort);
    const configuredPort =
      localPort !== undefined && localPort !== null && localPort !== '' && Number.isInteger(rawNum) && rawNum >= 0 && rawNum <= 65535
        ? rawNum
        : 0;
    const targetHost =
      listenHostOrOptions !== undefined ? normalizeListenHost(listenHostOrOptions) : this.host;
    const allowAutoFallback =
      extra.allowAutoFallback !== undefined
        ? Boolean(extra.allowAutoFallback)
        : process.env.BMP_NO_AUTO_BACKEND !== '1';
    const probeTimeoutMs = Number(extra.probeTimeoutMs) || LOCAL_PREFLIGHT_TIMEOUT_MS;

    // 默认模式（localPort=0）：直接分配随机空闲端口，不碰 8000 避免与本机 Docker 服务端冲突
    if (configuredPort === 0) {
      if (allowAutoFallback) {
        const randomPort = await allocateRandomFreePort(targetHost);
        return {
          configuredPort: 0,
          port: randomPort,
          reuseExisting: false,
          existingHealth: null,
          portFallbackReason: null,
        };
      }
      const extPortNum = Number(process.env.BMP_EXTERNAL_BACKEND_PORT);
      const externalPort =
        Number.isInteger(extPortNum) && extPortNum >= 1 && extPortNum <= 65535 ? extPortNum : 8000;
      const existing = await probeHealth(externalPort, probeTimeoutMs);
      return {
        configuredPort: 0,
        port: externalPort,
        reuseExisting: Boolean(existing.ok),
        existingHealth: existing.ok ? existing.data || { status: 'ok' } : null,
        portFallbackReason: (process.env.BMP_PORT_FALLBACK_REASON || '').trim() || null,
      };
    }

    const existing = await probeHealth(configuredPort, probeTimeoutMs);
    if (existing.ok) {
      if (!allowAutoFallback || isReusableLocalStandaloneHealth(existing.data)) {
        return {
          configuredPort,
          port: configuredPort,
          reuseExisting: true,
          existingHealth: existing.data || { status: 'ok' },
          portFallbackReason: null,
        };
      }

      const fallbackPort = await allocateRandomFreePort(targetHost);
      const rawDb = String((existing.data && existing.data.db_type) || '').trim().toLowerCase();
      const serviceLabel =
        rawDb === 'postgresql' || rawDb === 'postgres'
          ? 'PostgreSQL 团队服务端'
          : existing.data && existing.data.auth_required === true
            ? '开启账号鉴权的服务端'
            : '其他服务端';
      return {
        configuredPort,
        port: fallbackPort,
        reuseExisting: false,
        existingHealth: null,
        portFallbackReason: `检测到本机 ${configuredPort} 端口已被 ${serviceLabel} 占用，本地单机 SQLite 服务已自动切换至 ${fallbackPort} 端口运行`,
      };
    }

    if (!allowAutoFallback) {
      return {
        configuredPort,
        port: configuredPort,
        reuseExisting: false,
        existingHealth: null,
        portFallbackReason: null,
      };
    }

    const free = await isLocalPortFree(configuredPort, targetHost);
    if (free) {
      return {
        configuredPort,
        port: configuredPort,
        reuseExisting: false,
        existingHealth: null,
        portFallbackReason: null,
      };
    }

    const fallbackPort = await allocateRandomFreePort(targetHost);
    return {
      configuredPort,
      port: fallbackPort,
      reuseExisting: false,
      existingHealth: null,
      portFallbackReason: `检测到本机 ${configuredPort} 端口已被其他程序占用，本地单机 SQLite 服务已自动切换至 ${fallbackPort} 端口运行`,
    };
  }

  /**
   * 确保本地模式后端可用：支持随机空闲端口（localPort=0）与固定端口冲突自动避让。
   * @param {number} [localPort]
   * @param {{ allowLanAccess?: boolean, host?: string, resolvedTarget?: { configuredPort?: number, port: number, reuseExisting?: boolean, existingHealth?: object | null, portFallbackReason?: string | null } }} [options]
   */
  async ensureStarted(localPort = 0, options = {}) {
    const rawNum = Number(localPort);
    const configuredPort =
      localPort !== undefined && localPort !== null && localPort !== '' && Number.isInteger(rawNum) && rawNum >= 0 && rawNum <= 65535
        ? rawNum
        : 0;
    const hasExplicitHost =
      options && typeof options === 'object' && (options.allowLanAccess !== undefined || options.host !== undefined);
    const targetHost = hasExplicitHost ? normalizeListenHost(options) : this.host;
    const allowLanAccess = targetHost === '0.0.0.0';
    const configuredPortChanged = this.configuredPort !== configuredPort;
    const hostChanged = this.host !== targetHost;

    if (
      !configuredPortChanged &&
      !hostChanged &&
      this.mode === 'local' &&
      this.hasManagedProcess() &&
      (this.state === 'running' || this.state === 'starting')
    ) {
      if (this.startPromise) {
        return this.startPromise;
      }
      return this.refreshStatus();
    }

    if (this.hasManagedProcess()) {
      await this.stop();
    }

    const preResolved =
      options && typeof options === 'object' && options.resolvedTarget && typeof options.resolvedTarget === 'object'
        ? options.resolvedTarget
        : null;
    const initialPort =
      preResolved && Number.isInteger(preResolved.port) && preResolved.port > 0
        ? preResolved.port
        : configuredPort > 0
          ? configuredPort
          : this.port > 0
            ? this.port
            : 8000;

    const gen = ++this.generation;
    this.mode = 'local';
    this.host = targetHost;
    this.allowLanAccess = allowLanAccess;
    this.configuredPort = configuredPort;
    this.port = initialPort;
    this.portFallbackReason = preResolved ? preResolved.portFallbackReason || null : null;
    this.apiBase = `http://127.0.0.1:${initialPort}/api`;
    this.webDistDir = this.resolveWebDistDir();
    this.state = 'starting';
    this.error = null;
    this._notifyStatus();

    const run = async () => {
      // 1. 探测/分配实际可用端口（自动避让 Docker PostgreSQL 服务端或其他端口占用）
      const resolved =
        preResolved ||
        (await this.resolveLocalTarget(configuredPort, targetHost, {
          allowAutoFallback: process.env.BMP_NO_AUTO_BACKEND !== '1',
        }));
      if (gen !== this.generation) return this.getStatus();

      const actualPort = resolved.port;
      this.port = actualPort;
      this.apiBase = `http://127.0.0.1:${actualPort}/api`;
      this.portFallbackReason = resolved.portFallbackReason || null;

      if (resolved.reuseExisting) {
        this.state = 'external';
        this.managed = false;
        this.pid = null;
        this.source = 'external';
        this.health = resolved.existingHealth || { status: 'ok' };
        this.error = null;
        this._notifyStatus();
        return this.getStatus();
      }

      // 若外部显式禁用自动拉起，则只报告未运行
      if (process.env.BMP_NO_AUTO_BACKEND === '1') {
        this.state = 'stopped';
        this.managed = false;
        this.pid = null;
        this.source = 'none';
        this.health = null;
        this.error = '已通过 BMP_NO_AUTO_BACKEND=1 禁用自动启动本地后端';
        this._notifyStatus();
        return this.getStatus();
      }

      // 2. 查找可拉起的后端命令
      const launch = this.resolveLaunchCommand(actualPort, targetHost);
      if (!launch) {
        this.state = 'error';
        this.managed = false;
        this.pid = null;
        this.source = 'none';
        this.health = null;
        this.error = '未检测到内置本地服务，请检查安装目录或切换到远程服务器模式';
        this._notifyStatus();
        return this.getStatus();
      }

      // 3. 拉起托管子进程
      this.state = 'starting';
      this.managed = true;
      this.source = launch.source;
      this.health = null;
      this.error = null;
      this.recentLogs = [];

      const childEnv = this.buildChildEnv(actualPort, targetHost);
      let child;
      try {
        child = spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: childEnv,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        this.state = 'error';
        this.managed = false;
        this.pid = null;
        this.error = `启动本地后端失败: ${err instanceof Error ? err.message : String(err)}`;
        this._notifyStatus();
        return this.getStatus();
      }

      this.child = child;
      this.pid = child.pid || null;

      let spawnError = null;
      let exitInfo = null;

      if (child.stdout) {
        child.stdout.on('data', (chunk) => this._appendLog('[out] ', chunk));
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => this._appendLog('[err] ', chunk));
      }

      child.on('error', (err) => {
        spawnError = err;
        this._appendLog('[spawn-err] ', err.message || String(err));
        if (this.child === child) {
          this.child = null;
          this.pid = null;
          this.managed = false;
          if (gen === this.generation) {
            this.state = 'error';
            this.error = `无法启动本地后端进程（${launch.command}）: ${err.message}`;
            this._notifyStatus();
          }
        }
      });

      child.on('exit', (code, signal) => {
        exitInfo = { code, signal };
        if (this.child === child) {
          this.child = null;
          this.pid = null;
          this.managed = false;
          if (gen === this.generation && (this.state === 'starting' || this.state === 'running')) {
            this.state = 'error';
            const tail = this.recentLogs.slice(-3).join(' | ');
            this.error = `本地后端进程异常退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）${tail ? `：${tail}` : ''}`;
            this._notifyStatus();
          }
        }
      });

      // 4. 轮询 /api/health 直到就绪（最长约 25s）
      const deadline = Date.now() + STARTUP_MAX_WAIT_MS;
      while (Date.now() < deadline) {
        if (gen !== this.generation) {
          return this.getStatus();
        }
        if (spawnError || exitInfo) {
          return this.getStatus();
        }

        const probe = await probeHealth(actualPort, HEALTH_PROBE_TIMEOUT_MS);
        if (gen !== this.generation) {
          return this.getStatus();
        }
        if (probe.ok) {
          this.state = 'running';
          this.health = probe.data || { status: 'ok' };
          this.error = null;
          this._notifyStatus();
          return this.getStatus();
        }

        await delay(STARTUP_POLL_INTERVAL_MS);
      }

      if (gen === this.generation && this.state === 'starting') {
        // 启动超时前先彻底终止残留子进程，避免后续重试泄漏僵尸后端锁死 SQLite
        const timedOutChild = this.child;
        const wasManaged = this.managed;
        this.child = null;
        this.pid = null;
        this.managed = false;
        this.health = null;
        this.state = 'error';
        this.error = '本地后端启动超时（25秒内未响应健康检查），请检查端口占用或依赖环境';
        await this._terminateChildProcess(timedOutChild, wasManaged);
        this._notifyStatus();
      }
      return this.getStatus();
    };

    const promise = run().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return promise;
  }

  /**
   * 切换到远程模式：可靠停止托管的本地子进程。
   * @param {string} remoteApiBase
   */
  async switchToRemote(remoteApiBase) {
    await this.stop();
    this.mode = 'remote';
    this.apiBase = remoteApiBase || '';
    this.portFallbackReason = null;
    this.state = 'idle';
    this.source = 'remote';
    this.health = null;
    this.error = null;
    this._notifyStatus();
    return this.getStatus();
  }

  /**
   * 重启本地托管后端。
   * @param {number} [localPort]
   * @param {{ allowLanAccess?: boolean, host?: string, resolvedTarget?: object }} [options]
   */
  async restart(localPort, options) {
    const rawNum = Number(localPort);
    const targetPort =
      localPort !== undefined && localPort !== null && localPort !== '' && Number.isInteger(rawNum) && rawNum >= 0 && rawNum <= 65535
        ? rawNum
        : this.configuredPort;
    const targetOptions =
      options && typeof options === 'object'
        ? options
        : { allowLanAccess: this.allowLanAccess, host: this.host };
    await this.stop();
    return this.ensureStarted(targetPort, targetOptions);
  }

  /**
   * 刷新当前后端健康状态。
   */
  async refreshStatus() {
    if (this.mode === 'remote') {
      return this.getStatus();
    }
    if (this.state === 'starting') {
      return this.getStatus();
    }

    const probe = await probeHealth(this.port, 1200);
    if (probe.ok) {
      this.health = probe.data || { status: 'ok' };
      this.error = null;
      if (this.hasManagedProcess()) {
        this.state = 'running';
      } else {
        this.state = 'external';
        this.source = 'external';
      }
    } else {
      this.health = null;
      if (this.state === 'external') {
        this.state = 'stopped';
        this.source = 'none';
      } else if (this.state === 'running' && !this.hasManagedProcess()) {
        this.state = 'stopped';
      }
    }
    return this.getStatus();
  }

  /**
   * 终止指定的托管子进程及其进程组（Windows 使用 taskkill /T /F，POSIX 使用进程组信号兜底）。
   * @param {import('child_process').ChildProcess | null} child
   * @param {boolean} wasManaged
   */
  async _terminateChildProcess(child, wasManaged) {
    const pid = child ? child.pid : null;
    if (!wasManaged || !child || !pid || child.exitCode !== null) {
      return;
    }

    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
          resolve();
        });
      });
      return;
    }

    const sendPosixSignal = (sig) => {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // 非进程组领头或已退出时回退单进程 kill
      }
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };
      const timer = setTimeout(() => {
        sendPosixSignal('SIGKILL');
        done();
      }, 2000);

      child.once('exit', () => {
        clearTimeout(timer);
        done();
      });

      try {
        sendPosixSignal('SIGTERM');
      } catch {
        clearTimeout(timer);
        done();
      }
    });
  }

  /**
   * 异步可靠终止托管的子进程树（Windows 下使用 taskkill /T /F，POSIX 下终止整个进程组）。
   */
  async stop() {
    this.generation += 1;
    const child = this.child;
    const wasManaged = this.managed;

    this.child = null;
    this.pid = null;
    this.managed = false;
    this.health = null;
    if (this.mode === 'local') {
      this.state = 'stopped';
    }

    await this._terminateChildProcess(child, wasManaged);
    this._notifyStatus();
  }

  /**
   * 同步兜底终止托管子进程树（用于 will-quit / 进程退出最后防线）。
   */
  stopSync() {
    this.generation += 1;
    const child = this.child;
    const pid = child ? child.pid : null;
    const wasManaged = this.managed;

    this.child = null;
    this.pid = null;
    this.managed = false;

    if (!wasManaged || !child || !pid || child.exitCode !== null) {
      return;
    }

    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        // ignore
      }
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  }
}

module.exports = {
  BackendManager,
  isLocalUrl,
  normalizeApiBase,
  normalizeListenHost,
  isInsideAsarArchive,
  resolveWebDistDir,
  getLanIPv4Addresses,
  computeBrowserUrls,
  isReusableLocalStandaloneHealth,
  checkTcpPortReachable,
  checkTcpPortBindable,
  isLocalPortFree,
  allocateRandomFreePort,
  findAvailableLocalPort,
  probeHealth,
  hasEnvKeyInDotEnv,
};
