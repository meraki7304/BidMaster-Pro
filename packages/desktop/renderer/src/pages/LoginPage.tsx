import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Laptop,
  Loader2,
  RefreshCw,
  Server,
  Settings2,
} from 'lucide-react';
import logoImg from '../assets/logo.png';
import {
  authApi,
  checkHealth,
  formatDbType,
  getApiBase,
  getApiErrorMessage,
  inferLocalPortFromBase,
  isLocalApiBase,
  normalizeApiBase,
  setApiBase,
  type BackendStatus,
  type ConnectionMode,
  type HealthCheckResponse,
} from '../services/api';
import { DEFAULT_LOCAL_USER, useAppStore } from '../stores/appStore';

const CONNECTION_MODE_STORAGE_KEY = 'bidmaster_connection_mode';

interface TestConnectionResult {
  ok: boolean;
  degraded?: boolean;
  message: string;
  dbType?: string;
  authRequired?: boolean;
  latencyMs?: number;
}

export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    setUser,
    setToken,
    setAuthRequired,
    setDbType,
    authRequired,
    token,
    logout,
  } = useAppStore();
  const isSwitchMode = new URLSearchParams(location.search).get('switch') === '1';

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('BidMaster@2026');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // 服务连接模式与健康检查状态
  const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI);
  const [configOpen, setConfigOpen] = useState(() => isSwitchMode);
  const [activeMode, setActiveMode] = useState<ConnectionMode>(() => {
    const initialBase = getApiBase();
    return isLocalApiBase(initialBase) ? 'local' : 'remote';
  });
  const [activeApiBase, setActiveApiBase] = useState<string>(() => getApiBase());
  const [draftMode, setDraftMode] = useState<ConnectionMode>(() => {
    const initialBase = getApiBase();
    return isLocalApiBase(initialBase) ? 'local' : 'remote';
  });
  const [draftRemoteUrl, setDraftRemoteUrl] = useState<string>(() => {
    const initialBase = getApiBase();
    return isLocalApiBase(initialBase) ? '' : initialBase;
  });
  const [draftLocalPort, setDraftLocalPort] = useState<string>(() =>
    String(inferLocalPortFromBase(getApiBase()))
  );

  const [backendStatus, setBackendStatus] = useState<BackendStatus | null>(null);
  const [health, setHealth] = useState<HealthCheckResponse | null>(null);
  const [healthChecking, setHealthChecking] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [restartingBackend, setRestartingBackend] = useState(false);

  const pollTimerRef = useRef<number | null>(null);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const syncStoreWithHealth = useCallback(
    (data: HealthCheckResponse, base: string) => {
      const resolvedDbType = data.db_type || (isLocalApiBase(base) ? 'sqlite' : 'postgresql');
      const required =
        typeof data.auth_required === 'boolean'
          ? data.auth_required
          : resolvedDbType.toLowerCase() !== 'sqlite';
      setAuthRequired(required);
      setDbType(resolvedDbType);
      if (!required) {
        if (!useAppStore.getState().user) {
          setUser(DEFAULT_LOCAL_USER);
        }
        authApi
          .me()
          .then((res) => {
            if (!useAppStore.getState().authRequired && res.data?.id) {
              setUser(res.data);
            }
          })
          .catch(() => undefined);
      }
    },
    [setAuthRequired, setDbType, setUser]
  );

  const refreshHealth = useCallback(
    async (targetBase?: string) => {
      const base = targetBase || getApiBase();
      setHealthChecking(true);
      try {
        const data = await checkHealth(base);
        setHealth(data);
        setHealthError(null);
        syncStoreWithHealth(data, base);
        return data;
      } catch (err: unknown) {
        setHealth(null);
        setHealthError(getApiErrorMessage(err, '无法连接到后端服务'));
        return null;
      } finally {
        setHealthChecking(false);
      }
    },
    [syncStoreWithHealth]
  );

  const startBackendPolling = useCallback(
    (targetBase: string) => {
      clearPollTimer();
      if (!window.electronAPI?.getBackendStatus) return;

      let attempts = 0;
      pollTimerRef.current = window.setInterval(async () => {
        attempts += 1;
        try {
          const status = await window.electronAPI!.getBackendStatus();
          setBackendStatus(status);
          if (status.state === 'running' || status.state === 'external') {
            clearPollTimer();
            if (status.health && typeof status.health.auth_required === 'boolean') {
              setHealth(status.health);
              setHealthError(null);
              syncStoreWithHealth(status.health, targetBase);
            } else {
              await refreshHealth(targetBase);
            }
            return;
          }
          if (status.state !== 'starting' || attempts >= 20) {
            clearPollTimer();
            if (status.state === 'error' && status.error) {
              setHealth(null);
              setHealthError(status.error);
            }
          }
        } catch {
          if (attempts >= 20) clearPollTimer();
        }
      }, 1500);
    },
    [clearPollTimer, refreshHealth, syncStoreWithHealth]
  );

  useEffect(() => {
    let mounted = true;

    const initConnection = async () => {
      if (window.electronAPI?.getConfig) {
        try {
          const cfg = await window.electronAPI.getConfig();
          if (!mounted) return;
          setActiveMode(cfg.mode);
          setDraftMode(cfg.mode);
          setDraftRemoteUrl(cfg.remoteApiUrl || '');
          setDraftLocalPort(String(cfg.localPort || 8000));
          const applied = setApiBase(cfg.effectiveApiBase);
          setActiveApiBase(applied);

          const status = await window.electronAPI.getBackendStatus();
          if (!mounted) return;
          setBackendStatus(status);

          if (cfg.mode === 'local' && status.state === 'starting') {
            startBackendPolling(applied);
          } else if (
            status.health &&
            typeof status.health.auth_required === 'boolean' &&
            (status.state === 'running' || status.state === 'external')
          ) {
            setHealth(status.health);
            setHealthError(null);
            syncStoreWithHealth(status.health, applied);
          } else {
            await refreshHealth(applied);
          }
          return;
        } catch {
          // 回退到默认探测
        }
      } else {
        try {
          const storedMode = localStorage.getItem(CONNECTION_MODE_STORAGE_KEY);
          if (storedMode === 'local' || storedMode === 'remote') {
            setActiveMode(storedMode);
            setDraftMode(storedMode);
          }
        } catch {
          // ignore
        }
      }

      if (mounted) {
        await refreshHealth(getApiBase());
      }
    };

    void initConnection();
    return () => {
      mounted = false;
      clearPollTimer();
    };
  }, [clearPollTimer, refreshHealth, startBackendPolling, syncStoreWithHealth]);

  const computeDraftTarget = (): { ok: true; base: string; port: number } | { ok: false; error: string } => {
    const port = Number(draftLocalPort);
    if (draftMode === 'local') {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { ok: false, error: '请输入有效的本地端口号（1 - 65535）' };
      }
      return { ok: true, base: `http://127.0.0.1:${port}/api`, port };
    }

    const trimmedRemote = draftRemoteUrl.trim();
    if (!trimmedRemote) {
      return { ok: false, error: '请输入远程服务器地址（例如 http://192.168.1.100:8000）' };
    }
    const normalized = normalizeApiBase(trimmedRemote);
    try {
      new URL(normalized);
    } catch {
      return { ok: false, error: '服务器地址格式无效，请检查协议、IP/域名与端口' };
    }
    const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 8000;
    return { ok: true, base: normalized, port: safePort };
  };

  const handleTestConnection = async () => {
    setSaveFeedback(null);
    const target = computeDraftTarget();
    if (!target.ok) {
      setTestResult({ ok: false, message: target.error });
      return;
    }

    setTesting(true);
    setTestResult(null);
    const startedAt = performance.now();
    try {
      const data = await checkHealth(target.base);
      const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
      const dbType = formatDbType(data.db_type);
      const targetAuthRequired =
        typeof data.auth_required === 'boolean'
          ? data.auth_required
          : (data.db_type || '').toLowerCase() !== 'sqlite';
      if (data.db_ready) {
        setTestResult({
          ok: true,
          message: `连接成功（${data.status || 'ok'}）`,
          dbType,
          authRequired: targetAuthRequired,
          latencyMs,
        });
      } else {
        setTestResult({
          ok: false,
          degraded: true,
          message: '服务已连通，但数据库尚未就绪',
          dbType,
          authRequired: targetAuthRequired,
          latencyMs,
        });
      }
    } catch (err: unknown) {
      setTestResult({
        ok: false,
        message: getApiErrorMessage(err, '连接失败，请确认目标服务已启动且网络可达'),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSaveConfig = async () => {
    setSaveFeedback(null);
    setError('');
    const target = computeDraftTarget();
    if (!target.ok) {
      setSaveFeedback({ type: 'error', text: target.error });
      return;
    }

    const prevBase = activeApiBase;
    setSavingConfig(true);
    clearPollTimer();
    try {
      let applied: string;
      let nextMode: ConnectionMode = draftMode;

      if (window.electronAPI?.saveConfig) {
        const saved = await window.electronAPI.saveConfig({
          mode: draftMode,
          remoteApiUrl: draftRemoteUrl.trim(),
          localPort: target.port,
        });
        applied = setApiBase(saved.effectiveApiBase);
        nextMode = saved.mode;
        setActiveMode(saved.mode);
        setActiveApiBase(applied);
        setDraftRemoteUrl(saved.remoteApiUrl || '');
        setDraftLocalPort(String(saved.localPort));

        if (applied !== prevBase) {
          logout();
        }
        setAuthRequired(nextMode === 'remote');

        const status = saved.backendStatus || (await window.electronAPI.getBackendStatus());
        setBackendStatus(status);

        if (saved.mode === 'local' && status.state === 'starting') {
          setHealth(null);
          setHealthError(null);
          setDbType('sqlite');
          setUser(DEFAULT_LOCAL_USER);
          startBackendPolling(applied);
          setSaveFeedback({ type: 'success', text: '已切换到本地单机模式，正在启动内置服务...' });
        } else {
          const data = await refreshHealth(applied);
          if (!data && nextMode === 'remote') {
            setAuthRequired(true);
          }
          setSaveFeedback({ type: 'success', text: '连接配置已保存并立即生效' });
        }
      } else {
        applied = setApiBase(target.base);
        try {
          localStorage.setItem(CONNECTION_MODE_STORAGE_KEY, draftMode);
        } catch {
          // ignore
        }
        setActiveMode(draftMode);
        setActiveApiBase(applied);

        if (applied !== prevBase) {
          logout();
        }
        setAuthRequired(draftMode === 'remote');

        const data = await refreshHealth(applied);
        if (!data && draftMode === 'remote') {
          setAuthRequired(true);
        }
        setSaveFeedback({ type: 'success', text: '连接地址已更新并立即生效' });
      }
    } catch (err: unknown) {
      setSaveFeedback({
        type: 'error',
        text: getApiErrorMessage(err, '保存配置失败'),
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRestartBackend = async () => {
    if (!window.electronAPI?.restartBackend) return;
    setRestartingBackend(true);
    setSaveFeedback(null);
    try {
      const status = await window.electronAPI.restartBackend();
      setBackendStatus(status);
      if (status.state === 'starting') {
        startBackendPolling(activeApiBase);
      } else if (
        status.health &&
        typeof status.health.auth_required === 'boolean' &&
        (status.state === 'running' || status.state === 'external')
      ) {
        setHealth(status.health);
        setHealthError(null);
        syncStoreWithHealth(status.health, activeApiBase);
      } else {
        await refreshHealth(activeApiBase);
      }
    } catch (err: unknown) {
      setHealthError(getApiErrorMessage(err, '重启本地服务失败'));
    } finally {
      setRestartingBackend(false);
    }
  };

  const handleEnterWorkspace = () => {
    setAuthRequired(false);
    if (!useAppStore.getState().user) {
      setUser(DEFAULT_LOCAL_USER);
    }
    navigate('/dashboard', { replace: true });
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await authApi.login(email, password);
      const { token: nextToken, user: nextUser } = res.data;
      localStorage.setItem('bidmaster_token', nextToken);
      localStorage.setItem('bidmaster_user', JSON.stringify(nextUser));
      setToken(nextToken);
      setUser(nextUser);
      navigate('/dashboard', { replace: true });
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'response' in err) {
        const axiosErr = err as { response?: { data?: { detail?: string } } };
        setError(axiosErr.response?.data?.detail || '登录失败');
      } else {
        setError('登录失败，请检查服务连接模式或网络状态');
      }
    } finally {
      setLoading(false);
    }
  };

  const effectiveAuthRequired =
    health && typeof health.auth_required === 'boolean' ? health.auth_required : authRequired;

  const isLocalStarting = activeMode === 'local' && backendStatus?.state === 'starting';
  const localBackendError =
    activeMode === 'local' && backendStatus?.state === 'error' ? backendStatus.error : null;

  const statusIndicator = (() => {
    if (isLocalStarting) {
      return { badgeClass: 'bm-badge-warning', dotColor: '#d97706', text: '本地服务启动中...' };
    }
    if (healthChecking && !health) {
      return { badgeClass: 'bm-badge-neutral', dotColor: '#64748b', text: '检测连接中...' };
    }
    if (health) {
      const dbLabel = formatDbType(health.db_type);
      if (health.db_ready) {
        return { badgeClass: 'bm-badge-success', dotColor: '#059669', text: `已连接 · ${dbLabel}` };
      }
      return { badgeClass: 'bm-badge-warning', dotColor: '#d97706', text: `数据库未就绪 · ${dbLabel}` };
    }
    return { badgeClass: 'bm-badge-danger', dotColor: '#dc2626', text: '未连接' };
  })();

  const normalizedRemotePreview =
    draftMode === 'remote' && draftRemoteUrl.trim() ? normalizeApiBase(draftRemoteUrl) : '';

  return (
    <div
      style={{
        minHeight: '100vh',
        position: 'relative',
        overflowY: 'auto',
        overflowX: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '28px 16px',
        background: 'var(--color-bg)',
      }}
    >
      {/* Subtle SVG Background */}
      <img
        src="/login-bg.svg"
        alt=""
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', objectFit: 'cover', zIndex: 0 }}
      />

      {/* Restrained ambient glow */}
      <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 1 }}>
        <div
          style={{
            position: 'absolute',
            top: '12%',
            right: '10%',
            width: '220px',
            height: '220px',
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(37,99,235,0.08) 0%, transparent 70%)',
            animation: 'loginFloat1 9s ease-in-out infinite',
          }}
        />
        <div
          style={{
            position: 'absolute',
            bottom: '16%',
            left: '8%',
            width: '180px',
            height: '180px',
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(37,99,235,0.06) 0%, transparent 70%)',
            animation: 'loginFloat2 11s ease-in-out infinite',
          }}
        />
      </div>

      {/* Login Card */}
      <div
        className="page-fade-in"
        style={{
          width: '448px',
          maxWidth: '100%',
          background: 'rgba(255, 255, 255, 0.98)',
          borderRadius: '16px',
          padding: '32px 34px',
          border: '1px solid rgba(226, 232, 240, 0.9)',
          boxShadow: '0 20px 50px rgba(15, 23, 42, 0.22), 0 4px 12px rgba(15, 23, 42, 0.08)',
          position: 'relative',
          zIndex: 10,
          backdropFilter: 'blur(16px)',
        }}
      >
        {/* Brand Identity */}
        <div style={{ textAlign: 'center', marginBottom: '24px' }}>
          <div
            style={{
              width: '50px',
              height: '50px',
              borderRadius: '12px',
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              boxShadow: 'var(--shadow-sm)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '12px',
              padding: '6px',
            }}
          >
            <img
              src={logoImg}
              alt="BidMaster Pro"
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          </div>
          <h1
            style={{
              fontSize: '22px',
              fontWeight: 700,
              letterSpacing: '-0.02em',
              color: 'var(--color-text)',
              margin: 0,
            }}
          >
            BidMaster Pro
          </h1>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '4px', marginBottom: 0 }}>
            全流程智能招投标平台
          </p>
        </div>

        {/* Service Connection Status & Expandable Config */}
        <div
          style={{
            marginBottom: '20px',
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            background: 'var(--color-surface-subtle)',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              padding: '10px 12px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0 }}>
              <span className={`bm-badge ${activeMode === 'local' ? 'bm-badge-primary' : 'bm-badge-neutral'}`}>
                {activeMode === 'local' ? <Laptop size={12} /> : <Server size={12} />}
                <span>{activeMode === 'local' ? '本地单机模式' : '远程团队服务器'}</span>
              </span>

              <span className={`bm-badge ${statusIndicator.badgeClass}`}>
                {isLocalStarting || (healthChecking && !health) ? (
                  <Loader2 size={11} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <span
                    style={{
                      width: '6px',
                      height: '6px',
                      borderRadius: '50%',
                      background: statusIndicator.dotColor,
                    }}
                  />
                )}
                <span>{statusIndicator.text}</span>
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                setConfigOpen((prev) => !prev);
                setTestResult(null);
                setSaveFeedback(null);
              }}
              className="bm-btn bm-btn-secondary bm-btn-sm"
              style={{ height: '28px', padding: '0 9px' }}
            >
              <Settings2 size={12} />
              <span>连接设置</span>
              {configOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>

          {/* Connection Error Callout */}
          {(localBackendError || (!health && !isLocalStarting && !healthChecking && healthError)) && (
            <div
              style={{
                padding: '9px 12px',
                borderTop: '1px solid var(--color-warning-border)',
                background: 'var(--color-warning-light)',
                color: '#92400e',
                fontSize: '12px',
                lineHeight: 1.5,
                display: 'flex',
                alignItems: 'flex-start',
                gap: '7px',
              }}
            >
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{localBackendError || healthError}</span>
            </div>
          )}

          {/* Expandable Connection Config Panel */}
          {configOpen && (
            <div
              style={{
                padding: '14px 12px 12px',
                borderTop: '1px solid var(--color-border)',
                background: 'var(--color-surface)',
              }}
            >
              <div
                style={{
                  fontSize: '12px',
                  fontWeight: 600,
                  color: 'var(--color-text-body)',
                  marginBottom: '8px',
                }}
              >
                服务连接模式
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '12px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setDraftMode('local');
                    setTestResult(null);
                    setSaveFeedback(null);
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '10px 11px',
                    borderRadius: '8px',
                    border:
                      draftMode === 'local'
                        ? '1.5px solid var(--color-primary)'
                        : '1px solid var(--color-border)',
                    background:
                      draftMode === 'local' ? 'var(--color-primary-light)' : 'var(--color-surface-subtle)',
                    cursor: 'pointer',
                    transition: 'all var(--transition-fast)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--color-text)',
                    }}
                  >
                    <Laptop
                      size={14}
                      color={draftMode === 'local' ? 'var(--color-primary)' : 'var(--color-text-secondary)'}
                    />
                    <span>本地单机</span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                    SQLite 免配置
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDraftMode('remote');
                    setTestResult(null);
                    setSaveFeedback(null);
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '10px 11px',
                    borderRadius: '8px',
                    border:
                      draftMode === 'remote'
                        ? '1.5px solid var(--color-primary)'
                        : '1px solid var(--color-border)',
                    background:
                      draftMode === 'remote' ? 'var(--color-primary-light)' : 'var(--color-surface-subtle)',
                    cursor: 'pointer',
                    transition: 'all var(--transition-fast)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12.5px',
                      fontWeight: 600,
                      color: 'var(--color-text)',
                    }}
                  >
                    <Server
                      size={14}
                      color={draftMode === 'remote' ? 'var(--color-primary)' : 'var(--color-text-secondary)'}
                    />
                    <span>远程服务器</span>
                  </div>
                  <div style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                    连接团队服务端
                  </div>
                </button>
              </div>

              {draftMode === 'local' ? (
                <div style={{ marginBottom: '12px' }}>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    本地服务端口
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={draftLocalPort}
                      onChange={(e) => setDraftLocalPort(e.target.value)}
                      className="bm-input bm-input-sm"
                      style={{ width: '112px' }}
                    />
                    <span
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        fontFamily: 'var(--font-mono)',
                        wordBreak: 'break-all',
                      }}
                    >
                      http://127.0.0.1:{draftLocalPort || '8000'}/api
                    </span>
                  </div>
                </div>
              ) : (
                <div style={{ marginBottom: '12px' }}>
                  <label className="bm-label" style={{ fontSize: '12px', marginBottom: '5px' }}>
                    远程服务器地址
                  </label>
                  <input
                    type="text"
                    value={draftRemoteUrl}
                    onChange={(e) => setDraftRemoteUrl(e.target.value)}
                    placeholder="http://192.168.1.100:8000"
                    className="bm-input bm-input-sm"
                  />
                  <div
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--color-text-secondary)',
                      marginTop: '5px',
                      wordBreak: 'break-all',
                    }}
                  >
                    {normalizedRemotePreview
                      ? `实际请求地址: ${normalizedRemotePreview}`
                      : '可输入 http://IP:端口，保存时自动补全 /api 后缀'}
                  </div>
                </div>
              )}

              {testResult && (
                <div
                  className={`bm-callout ${
                    testResult.ok
                      ? 'bm-callout-success'
                      : testResult.degraded
                        ? 'bm-callout-warning'
                        : 'bm-callout-danger'
                  }`}
                  style={{ marginBottom: '10px', padding: '8px 10px', fontSize: '12px' }}
                >
                  {testResult.ok ? (
                    <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                  ) : (
                    <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                  )}
                  <span>
                    {testResult.message}
                    {testResult.dbType ? ` · 数据库: ${testResult.dbType}` : ''}
                    {typeof testResult.authRequired === 'boolean'
                      ? ` · ${testResult.authRequired ? '需账号登录' : '免登录'}`
                      : ''}
                    {testResult.latencyMs !== undefined ? ` · ${testResult.latencyMs}ms` : ''}
                  </span>
                </div>
              )}

              {saveFeedback && (
                <div
                  className={`bm-callout ${
                    saveFeedback.type === 'success' ? 'bm-callout-info' : 'bm-callout-danger'
                  }`}
                  style={{ marginBottom: '10px', padding: '8px 10px', fontSize: '12px' }}
                >
                  <span>{saveFeedback.text}</span>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testing || savingConfig}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ flex: 1 }}
                >
                  {testing && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  <span>测试连接</span>
                </button>

                <button
                  type="button"
                  onClick={handleSaveConfig}
                  disabled={savingConfig || testing}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                  style={{ flex: 1 }}
                >
                  {savingConfig && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                  <span>保存并应用</span>
                </button>

                {isElectron && activeMode === 'local' && (
                  <button
                    type="button"
                    onClick={handleRestartBackend}
                    disabled={restartingBackend}
                    title="重启本地内置后端"
                    className="bm-btn bm-btn-secondary bm-btn-sm bm-btn-icon"
                  >
                    <RefreshCw
                      size={13}
                      style={restartingBackend ? { animation: 'spin 1s linear infinite' } : undefined}
                    />
                  </button>
                )}
              </div>

              <div
                style={{
                  marginTop: '9px',
                  fontSize: '11.5px',
                  color: 'var(--color-text-muted)',
                  fontFamily: 'var(--font-mono)',
                  wordBreak: 'break-all',
                }}
              >
                当前生效接口: {activeApiBase}
              </div>
            </div>
          )}
        </div>

        {/* Auth Body: Local Mode Entry vs Team Login Form */}
        {!effectiveAuthRequired ? (
          <div>
            <div
              className="bm-callout bm-callout-success"
              style={{ flexDirection: 'column', gap: '6px', marginBottom: '18px', padding: '14px 16px' }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '14px',
                  fontWeight: 600,
                  color: '#065f46',
                }}
              >
                <CheckCircle2 size={16} color="var(--color-success)" />
                <span>
                  {activeMode === 'local' ? '本地单机免登录已启用' : '当前服务端已启用免登录模式'}
                </span>
              </div>
              <p style={{ fontSize: '12.5px', color: '#047857', lineHeight: 1.6, margin: 0 }}>
                {draftMode === 'remote' && activeMode === 'local'
                  ? '点击上方「保存并应用」切换到远程团队服务器后，将自动展示团队账号密码登录表单。'
                  : '单机个人模式数据存储在本机 SQLite，无需输入账号密码即可直接使用全部功能；如需多人协作，可在上方切换远程团队服务器。'}
              </p>
            </div>

            <button
              type="button"
              onClick={handleEnterWorkspace}
              className="bm-btn bm-btn-primary bm-btn-lg"
              style={{ width: '100%' }}
            >
              <span>{isSwitchMode ? '返回工作台' : '进入工作台'}</span>
              <ArrowRight size={16} />
            </button>

            {!configOpen && (
              <button
                type="button"
                onClick={() => {
                  setConfigOpen(true);
                  setDraftMode('remote');
                  setTestResult(null);
                  setSaveFeedback(null);
                }}
                className="bm-btn bm-btn-secondary"
                style={{ width: '100%', marginTop: '10px', height: '38px' }}
              >
                <Server size={14} />
                <span>切换到远程团队服务器</span>
              </button>
            )}
          </div>
        ) : (
          <>
            <form onSubmit={handleLogin}>
              <div style={{ marginBottom: '16px' }}>
                <label className="bm-label" htmlFor="login-email">
                  邮箱
                </label>
                <input
                  id="login-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="请输入团队账号邮箱"
                  required
                  className="bm-input bm-input-lg"
                />
              </div>

              <div style={{ marginBottom: '20px' }}>
                <label className="bm-label" htmlFor="login-password">
                  密码
                </label>
                <input
                  id="login-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入登录密码"
                  required
                  className="bm-input bm-input-lg"
                />
              </div>

              {error && (
                <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
                  <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="bm-btn bm-btn-primary bm-btn-lg"
                style={{ width: '100%' }}
              >
                {loading && <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />}
                <span>{loading ? '登录中...' : '登 录'}</span>
              </button>
            </form>

            {isSwitchMode && Boolean(token) && (
              <button
                type="button"
                onClick={() => navigate('/dashboard', { replace: true })}
                className="bm-btn bm-btn-secondary"
                style={{ width: '100%', marginTop: '10px', height: '38px' }}
              >
                返回工作台
              </button>
            )}

            <div
              style={{
                marginTop: '18px',
                textAlign: 'center',
                fontSize: '12px',
                color: 'var(--color-text-muted)',
              }}
            >
              默认管理员: admin@bidmaster.pro / admin123（首次启动自动创建）
            </div>
          </>
        )}
      </div>

      {/* Subtle ambient background float keyframes */}
      <style>{`
        @keyframes loginFloat1 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(-16px) scale(1.04); }
        }
        @keyframes loginFloat2 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(14px) scale(1.06); }
        }
      `}</style>
    </div>
  );
}
