const { spawn, execFile, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);
const HEALTH_PROBE_TIMEOUT_MS = 1500;
const STARTUP_MAX_WAIT_MS = 25000;
const STARTUP_POLL_INTERVAL_MS = 500;
const MAX_RECENT_LOGS = 50;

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
   * @param {{ app: import('electron').App, repoRoot?: string }} options
   */
  constructor({ app, repoRoot }) {
    this.app = app;
    this.repoRoot = repoRoot || path.resolve(__dirname, '../../..');
    this.state = 'idle'; // 'idle' | 'starting' | 'running' | 'external' | 'stopped' | 'error'
    this.mode = 'local';
    this.port = 8000;
    this.apiBase = 'http://127.0.0.1:8000/api';
    this.child = null;
    this.pid = null;
    this.managed = false;
    this.source = 'none'; // 'bundled' | 'venv' | 'env-python' | 'system-python' | 'external' | 'remote' | 'none'
    this.health = null;
    this.error = null;
    this.recentLogs = [];
    this.generation = 0;
    this.startPromise = null;
  }

  hasManagedProcess() {
    return Boolean(this.managed && this.child && this.child.pid && this.child.exitCode === null);
  }

  getStatus() {
    return {
      state: this.state,
      mode: this.mode,
      port: this.port,
      apiBase: this.apiBase,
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
   * 按优先级查找本地后端可执行文件或仓库 Python 解释器。
   * 1) 打包内置可执行文件 resources/backend/bidmaster-server(.exe)
   * 2) 仓库根下的 venv / BMP_PYTHON_PATH / 系统 python（需存在 services/main.py）
   * @param {number} localPort
   */
  resolveLaunchCommand(localPort) {
    const binName = process.platform === 'win32' ? 'bidmaster-server.exe' : 'bidmaster-server';

    if (process.resourcesPath) {
      const bundledCandidates = [
        path.join(process.resourcesPath, 'backend', binName),
        path.join(process.resourcesPath, 'backend', 'bidmaster-server', binName),
      ];
      for (const candidate of bundledCandidates) {
        if (fs.existsSync(candidate)) {
          return {
            source: 'bundled',
            command: candidate,
            args: ['--host', '127.0.0.1', '--port', String(localPort)],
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
        '127.0.0.1',
        '--port',
        String(localPort),
      ];

      const venvPython = path.join(
        this.repoRoot,
        'venv',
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
   * 构建子进程环境变量：打包态全部写入 userData，开发态缺省注入 SQLite。
   * @param {number} localPort
   * @returns {NodeJS.ProcessEnv}
   */
  buildChildEnv(localPort) {
    const env = {
      ...process.env,
      BMP_HOST: '127.0.0.1',
      BMP_PORT: String(localPort),
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    };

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
      env.BMP_SQLITE_PATH = path.join(dataDir, 'bidmaster.db');
      env.BMP_ENV_FILE = path.join(userData, '.env');
      env.BMP_CHROMA_DIR = chromaDir;
      env.BMP_PROJECTS_ROOT = projectsRoot;
      env.BMP_UPLOADS_DIR = uploadsDir;
      env.BMP_EXPORTS_DIR = exportsDir;
      env.BMP_CHECKPOINTS_DIR = checkpointsDir;
    } else {
      const hasExplicitDb =
        Boolean((process.env.BMP_DB_TYPE || '').trim()) ||
        Boolean((process.env.BMP_DATABASE_URL || '').trim()) ||
        hasEnvKeyInDotEnv(path.join(this.repoRoot, '.env'), ['BMP_DB_TYPE', 'BMP_DATABASE_URL']);

      if (!hasExplicitDb) {
        env.BMP_DB_TYPE = 'sqlite';
      }
    }

    return env;
  }

  /**
   * 确保本地模式后端可用：先探测已有服务，不可达再按策略拉起。
   * @param {number} localPort
   */
  async ensureStarted(localPort = 8000) {
    const port = Number(localPort) || 8000;
    const portChanged = this.port !== port;

    if (
      !portChanged &&
      this.mode === 'local' &&
      this.hasManagedProcess() &&
      (this.state === 'running' || this.state === 'starting')
    ) {
      if (this.startPromise) {
        return this.startPromise;
      }
      return this.refreshStatus();
    }

    if (portChanged && this.hasManagedProcess()) {
      await this.stop();
    }

    const gen = ++this.generation;
    this.mode = 'local';
    this.port = port;
    this.apiBase = `http://127.0.0.1:${port}/api`;
    this.state = 'starting';
    this.error = null;

    const run = async () => {
      // 1. 先探测 127.0.0.1:localPort 是否已有外部后端运行
      const existing = await probeHealth(port, HEALTH_PROBE_TIMEOUT_MS);
      if (gen !== this.generation) return this.getStatus();

      if (existing.ok) {
        this.state = 'external';
        this.managed = false;
        this.pid = null;
        this.source = 'external';
        this.health = existing.data || { status: 'ok' };
        this.error = null;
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
        return this.getStatus();
      }

      // 2. 查找可拉起的后端命令
      const launch = this.resolveLaunchCommand(port);
      if (!launch) {
        this.state = 'error';
        this.managed = false;
        this.pid = null;
        this.source = 'none';
        this.health = null;
        this.error = '未检测到内置本地服务，请切换到远程服务器模式，或使用完整单机版安装包';
        return this.getStatus();
      }

      // 3. 拉起托管子进程
      this.state = 'starting';
      this.managed = true;
      this.source = launch.source;
      this.health = null;
      this.error = null;
      this.recentLogs = [];

      const childEnv = this.buildChildEnv(port);
      let child;
      try {
        child = spawn(launch.command, launch.args, {
          cwd: launch.cwd,
          env: childEnv,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        this.state = 'error';
        this.managed = false;
        this.pid = null;
        this.error = `启动本地后端失败: ${err instanceof Error ? err.message : String(err)}`;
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

        const probe = await probeHealth(port, HEALTH_PROBE_TIMEOUT_MS);
        if (gen !== this.generation) {
          return this.getStatus();
        }
        if (probe.ok) {
          this.state = 'running';
          this.health = probe.data || { status: 'ok' };
          this.error = null;
          return this.getStatus();
        }

        await delay(STARTUP_POLL_INTERVAL_MS);
      }

      if (gen === this.generation && this.state === 'starting') {
        this.state = 'error';
        this.error = '本地后端启动超时（25秒内未响应健康检查），请检查端口占用或依赖环境';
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
    this.state = 'idle';
    this.source = 'remote';
    this.health = null;
    this.error = null;
    return this.getStatus();
  }

  /**
   * 重启本地托管后端。
   * @param {number} [localPort]
   */
  async restart(localPort) {
    const targetPort = Number(localPort) || this.port || 8000;
    await this.stop();
    return this.ensureStarted(targetPort);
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
   * 异步可靠终止托管的子进程树（Windows 下使用 taskkill /T /F 兜底）。
   */
  async stop() {
    this.generation += 1;
    const child = this.child;
    const pid = child ? child.pid : null;
    const wasManaged = this.managed;

    this.child = null;
    this.pid = null;
    this.managed = false;
    this.health = null;
    if (this.mode === 'local') {
      this.state = 'stopped';
    }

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

    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (!finished) {
          finished = true;
          resolve();
        }
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, 2000);

      child.once('exit', () => {
        clearTimeout(timer);
        done();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        done();
      }
    });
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
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  BackendManager,
  isLocalUrl,
  normalizeApiBase,
  probeHealth,
  hasEnvKeyInDotEnv,
};
