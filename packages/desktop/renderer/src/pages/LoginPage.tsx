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
      return { color: '#d97706', bg: '#fef3c7', text: '本地服务启动中...' };
    }
    if (healthChecking && !health) {
      return { color: '#64748b', bg: '#f1f5f9', text: '检测连接中...' };
    }
    if (health) {
      const dbLabel = formatDbType(health.db_type);
      if (health.db_ready) {
        return { color: '#15803d', bg: '#dcfce7', text: `已连接 · ${dbLabel}` };
      }
      return { color: '#b45309', bg: '#fef3c7', text: `数据库未就绪 · ${dbLabel}` };
    }
    return { color: '#dc2626', bg: '#fee2e2', text: '未连接' };
  })();

  const normalizedRemotePreview =
    draftMode === 'remote' && draftRemoteUrl.trim() ? normalizeApiBase(draftRemoteUrl) : '';

  return (
    <div style={{
      minHeight: '100vh',
      position: 'relative',
      overflowY: 'auto',
      overflowX: 'hidden',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '24px 16px',
      boxSizing: 'border-box',
    }}>
      {/* SVG Background */}
      <img
        src="/login-bg.svg"
        alt=""
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', objectFit: 'cover', zIndex: 0 }}
      />

      {/* Animated floating glow overlays */}
      <div style={{ position: 'fixed', inset: 0, pointerEvents: 'none', zIndex: 1 }}>
        <div style={{
          position: 'absolute', top: '12%', right: '10%',
          width: '220px', height: '220px', borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(59,130,246,0.1) 0%, transparent 70%)',
          animation: 'loginFloat1 8s ease-in-out infinite',
        }} />
        <div style={{
          position: 'absolute', bottom: '18%', right: '28%',
          width: '160px', height: '160px', borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(26,86,219,0.07) 0%, transparent 70%)',
          animation: 'loginFloat2 10s ease-in-out infinite',
        }} />
        <div style={{
          position: 'absolute', top: '55%', left: '4%',
          width: '120px', height: '120px', borderRadius: '50%',
          background: 'radial-gradient(circle, rgba(147,197,253,0.06) 0%, transparent 70%)',
          animation: 'loginFloat3 12s ease-in-out infinite',
        }} />
      </div>

      {/* Login Card */}
      <div style={{
        width: '440px',
        maxWidth: '100%',
        background: 'rgba(255,255,255,0.97)',
        borderRadius: '16px',
        padding: '34px 36px',
        boxShadow: '0 20px 60px rgba(0,0,0,0.3), 0 0 0 1px rgba(255,255,255,0.1)',
        position: 'relative',
        zIndex: 10,
        backdropFilter: 'blur(20px)',
      }}>
        <div style={{ textAlign: 'center', marginBottom: '22px' }}>
          <div style={{
            width: '52px', height: '52px', borderRadius: '14px',
            background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            margin: '0 auto 14px', fontSize: '23px', color: 'white', fontWeight: 700,
            boxShadow: '0 4px 16px rgba(59,130,246,0.4)',
          }}>
            B
          </div>
          <h1 style={{ fontSize: '23px', fontWeight: 700, color: '#0f172a', margin: 0 }}>
            BidMaster Pro
          </h1>
          <p style={{ fontSize: '13px', color: '#64748b', marginTop: '6px', marginBottom: 0 }}>
            全流程智能招投标平台
          </p>
        </div>

        {/* 服务连接模式状态条与可展开配置面板 */}
        <div style={{
          marginBottom: '20px',
          border: '1px solid #e2e8f0',
          borderRadius: '10px',
          background: '#f8fafc',
          overflow: 'hidden',
        }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            padding: '10px 12px',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', minWidth: 0 }}>
              <span style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '3px 8px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 600,
                background: activeMode === 'local' ? '#dbeafe' : '#ede9fe',
                color: activeMode === 'local' ? '#1d4ed8' : '#6d28d9',
                whiteSpace: 'nowrap',
              }}>
                {activeMode === 'local' ? <Laptop size={13} /> : <Server size={13} />}
                {activeMode === 'local' ? '本地单机模式' : '远程团队服务器'}
              </span>

              <span style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                padding: '3px 8px',
                borderRadius: '999px',
                fontSize: '11px',
                fontWeight: 500,
                background: statusIndicator.bg,
                color: statusIndicator.color,
                whiteSpace: 'nowrap',
              }}>
                {isLocalStarting || (healthChecking && !health) ? (
                  <Loader2 size={11} style={{ animation: 'loginSpin 1s linear infinite' }} />
                ) : (
                  <span style={{
                    width: '6px',
                    height: '6px',
                    borderRadius: '50%',
                    background: statusIndicator.color,
                  }} />
                )}
                {statusIndicator.text}
              </span>
            </div>

            <button
              type="button"
              onClick={() => {
                setConfigOpen((prev) => !prev);
                setTestResult(null);
                setSaveFeedback(null);
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '4px 8px',
                border: '1px solid #cbd5e1',
                borderRadius: '6px',
                background: 'white',
                color: '#334155',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              <Settings2 size={12} />
              连接设置
              {configOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          </div>

          {/* 当前连接异常或本地服务错误提示 */}
          {(localBackendError || (!health && !isLocalStarting && !healthChecking && healthError)) && (
            <div style={{
              padding: '7px 12px',
              borderTop: '1px solid #e2e8f0',
              background: '#fffbeb',
              color: '#92400e',
              fontSize: '12px',
              lineHeight: 1.5,
              display: 'flex',
              alignItems: 'flex-start',
              gap: '6px',
            }}>
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{localBackendError || healthError}</span>
            </div>
          )}

          {/* 可展开的“服务连接模式”配置区 */}
          {configOpen && (
            <div style={{
              padding: '12px',
              borderTop: '1px solid #e2e8f0',
              background: 'white',
            }}>
              <div style={{ fontSize: '12px', fontWeight: 600, color: '#334155', marginBottom: '8px' }}>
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
                    padding: '9px 10px',
                    borderRadius: '8px',
                    border: draftMode === 'local' ? '1.5px solid #2563eb' : '1px solid #e2e8f0',
                    background: draftMode === 'local' ? '#eff6ff' : '#f8fafc',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', fontWeight: 600, color: '#0f172a' }}>
                    <Laptop size={13} color={draftMode === 'local' ? '#2563eb' : '#64748b'} />
                    本地单机
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>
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
                    padding: '9px 10px',
                    borderRadius: '8px',
                    border: draftMode === 'remote' ? '1.5px solid #2563eb' : '1px solid #e2e8f0',
                    background: draftMode === 'remote' ? '#eff6ff' : '#f8fafc',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', fontWeight: 600, color: '#0f172a' }}>
                    <Server size={13} color={draftMode === 'remote' ? '#2563eb' : '#64748b'} />
                    远程服务器
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>
                    连接团队服务端
                  </div>
                </button>
              </div>

              {draftMode === 'local' ? (
                <div style={{ marginBottom: '10px' }}>
                  <label style={{ display: 'block', fontSize: '12px', color: '#475569', marginBottom: '4px' }}>
                    本地服务端口
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={draftLocalPort}
                      onChange={(e) => setDraftLocalPort(e.target.value)}
                      style={{
                        width: '110px',
                        padding: '7px 10px',
                        border: '1px solid #cbd5e1',
                        borderRadius: '6px',
                        fontSize: '13px',
                        outline: 'none',
                      }}
                    />
                    <span style={{ fontSize: '11px', color: '#64748b', wordBreak: 'break-all' }}>
                      http://127.0.0.1:{draftLocalPort || '8000'}/api
                    </span>
                  </div>
                </div>
              ) : (
                <div style={{ marginBottom: '10px' }}>
                  <label style={{ display: 'block', fontSize: '12px', color: '#475569', marginBottom: '4px' }}>
                    远程服务器地址
                  </label>
                  <input
                    type="text"
                    value={draftRemoteUrl}
                    onChange={(e) => setDraftRemoteUrl(e.target.value)}
                    placeholder="http://192.168.1.100:8000"
                    style={{
                      width: '100%',
                      padding: '7px 10px',
                      border: '1px solid #cbd5e1',
                      borderRadius: '6px',
                      fontSize: '13px',
                      boxSizing: 'border-box',
                      outline: 'none',
                    }}
                  />
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '4px', wordBreak: 'break-all' }}>
                    {normalizedRemotePreview
                      ? `实际请求地址: ${normalizedRemotePreview}`
                      : '可输入 http://IP:端口，保存时自动补全 /api 后缀'}
                  </div>
                </div>
              )}

              {testResult && (
                <div style={{
                  marginBottom: '10px',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '6px',
                  background: testResult.ok ? '#f0fdf4' : testResult.degraded ? '#fffbeb' : '#fef2f2',
                  border: `1px solid ${testResult.ok ? '#bbf7d0' : testResult.degraded ? '#fde68a' : '#fecaca'}`,
                  color: testResult.ok ? '#166534' : testResult.degraded ? '#92400e' : '#b91c1c',
                }}>
                  {testResult.ok ? (
                    <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
                  ) : (
                    <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />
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
                <div style={{
                  marginBottom: '10px',
                  padding: '7px 10px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  background: saveFeedback.type === 'success' ? '#eff6ff' : '#fef2f2',
                  border: `1px solid ${saveFeedback.type === 'success' ? '#bfdbfe' : '#fecaca'}`,
                  color: saveFeedback.type === 'success' ? '#1e40af' : '#b91c1c',
                }}>
                  {saveFeedback.text}
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testing || savingConfig}
                  style={{
                    flex: 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '5px',
                    padding: '7px 10px',
                    borderRadius: '6px',
                    border: '1px solid #cbd5e1',
                    background: 'white',
                    color: '#334155',
                    fontSize: '12px',
                    fontWeight: 500,
                    cursor: testing ? 'not-allowed' : 'pointer',
                  }}
                >
                  {testing && <Loader2 size={12} style={{ animation: 'loginSpin 1s linear infinite' }} />}
                  测试连接
                </button>

                <button
                  type="button"
                  onClick={handleSaveConfig}
                  disabled={savingConfig || testing}
                  style={{
                    flex: 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '5px',
                    padding: '7px 10px',
                    borderRadius: '6px',
                    border: 'none',
                    background: savingConfig ? '#94a3b8' : '#2563eb',
                    color: 'white',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: savingConfig ? 'not-allowed' : 'pointer',
                  }}
                >
                  {savingConfig && <Loader2 size={12} style={{ animation: 'loginSpin 1s linear infinite' }} />}
                  保存并应用
                </button>

                {isElectron && activeMode === 'local' && (
                  <button
                    type="button"
                    onClick={handleRestartBackend}
                    disabled={restartingBackend}
                    title="重启本地内置后端"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '4px',
                      padding: '7px 9px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      background: '#f8fafc',
                      color: '#475569',
                      fontSize: '12px',
                      cursor: restartingBackend ? 'not-allowed' : 'pointer',
                    }}
                  >
                    <RefreshCw
                      size={12}
                      style={restartingBackend ? { animation: 'loginSpin 1s linear infinite' } : undefined}
                    />
                  </button>
                )}
              </div>

              <div style={{
                marginTop: '8px',
                fontSize: '11px',
                color: '#94a3b8',
                wordBreak: 'break-all',
              }}>
                当前生效接口: {activeApiBase}
              </div>
            </div>
          )}
        </div>

        {!effectiveAuthRequired ? (
          <div>
            <div style={{
              padding: '16px',
              borderRadius: '10px',
              background: '#f0fdf4',
              border: '1px solid #bbf7d0',
              marginBottom: '16px',
            }}>
              <div style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '14px',
                fontWeight: 600,
                color: '#166534',
                marginBottom: '6px',
              }}>
                <CheckCircle2 size={16} color="#16a34a" />
                {activeMode === 'local' ? '本地单机免登录已启用' : '当前服务端已启用免登录模式'}
              </div>
              <p style={{
                fontSize: '12px',
                color: '#15803d',
                lineHeight: 1.6,
                margin: 0,
              }}>
                {draftMode === 'remote' && activeMode === 'local'
                  ? '点击上方「保存并应用」切换到远程团队服务器后，将自动展示团队账号密码登录表单。'
                  : '单机个人模式数据存储在本机 SQLite，无需输入账号密码即可直接使用全部功能；如需多人协作，可在上方切换远程团队服务器。'}
              </p>
            </div>

            <button
              type="button"
              onClick={handleEnterWorkspace}
              style={{
                width: '100%',
                padding: '12px',
                background: 'linear-gradient(135deg, #10b981, #059669)',
                color: 'white',
                border: 'none',
                borderRadius: '8px',
                fontSize: '15px',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                boxShadow: '0 4px 16px rgba(16,185,129,0.35)',
              }}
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
                style={{
                  width: '100%',
                  marginTop: '10px',
                  padding: '9px 12px',
                  background: 'white',
                  color: '#2563eb',
                  border: '1px solid #bfdbfe',
                  borderRadius: '8px',
                  fontSize: '13px',
                  fontWeight: 500,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                }}
              >
                <Server size={14} />
                切换到远程团队服务器
              </button>
            )}
          </div>
        ) : (
          <>
            <form onSubmit={handleLogin}>
              <div style={{ marginBottom: '18px' }}>
                <label style={{
                  fontSize: '13px', fontWeight: 500, color: '#374151',
                  display: 'block', marginBottom: '6px',
                }}>
                  邮箱
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="请输入邮箱"
                  required
                  style={{
                    width: '100%', padding: '10px 14px',
                    border: '1px solid #d1d5db', borderRadius: '8px',
                    fontSize: '14px', boxSizing: 'border-box',
                    outline: 'none', transition: 'border-color 0.2s',
                  }}
                  onFocus={(e) => e.target.style.borderColor = '#3b82f6'}
                  onBlur={(e) => e.target.style.borderColor = '#d1d5db'}
                />
              </div>

              <div style={{ marginBottom: '22px' }}>
                <label style={{
                  fontSize: '13px', fontWeight: 500, color: '#374151',
                  display: 'block', marginBottom: '6px',
                }}>
                  密码
                </label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  required
                  style={{
                    width: '100%', padding: '10px 14px',
                    border: '1px solid #d1d5db', borderRadius: '8px',
                    fontSize: '14px', boxSizing: 'border-box',
                    outline: 'none', transition: 'border-color 0.2s',
                  }}
                  onFocus={(e) => e.target.style.borderColor = '#3b82f6'}
                  onBlur={(e) => e.target.style.borderColor = '#d1d5db'}
                />
              </div>

              {error && (
                <div style={{
                  marginBottom: '16px', padding: '10px 14px',
                  background: '#fef2f2', border: '1px solid #fecaca',
                  borderRadius: '8px', fontSize: '13px', color: '#dc2626',
                }}>
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                style={{
                  width: '100%', padding: '12px',
                  background: loading ? '#94a3b8' : 'linear-gradient(135deg, #3b82f6, #1d4ed8)',
                  color: 'white', border: 'none', borderRadius: '8px',
                  fontSize: '15px', fontWeight: 600, cursor: loading ? 'not-allowed' : 'pointer',
                  transition: 'opacity 0.2s',
                  boxShadow: loading ? 'none' : '0 4px 16px rgba(59,130,246,0.4)',
                }}
              >
                {loading ? '登录中...' : '登 录'}
              </button>
            </form>

            {isSwitchMode && Boolean(token) && (
              <button
                type="button"
                onClick={() => navigate('/dashboard', { replace: true })}
                style={{
                  width: '100%',
                  marginTop: '10px',
                  padding: '9px 12px',
                  background: '#f8fafc',
                  color: '#475569',
                  border: '1px solid #e2e8f0',
                  borderRadius: '8px',
                  fontSize: '13px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                返回工作台
              </button>
            )}

            <div style={{
              marginTop: '20px', textAlign: 'center',
              fontSize: '12px', color: '#94a3b8',
            }}>
              默认管理员: admin@bidmaster.pro / admin123（首次启动自动创建）
            </div>
          </>
        )}
      </div>

      {/* CSS Animations */}
      <style>{`
        @keyframes loginFloat1 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(-20px) scale(1.05); }
        }
        @keyframes loginFloat2 {
          0%, 100% { transform: translateY(0px) scale(1); }
          50% { transform: translateY(15px) scale(1.08); }
        }
        @keyframes loginFloat3 {
          0%, 100% { transform: translateX(0px); }
          50% { transform: translateX(20px); }
        }
        @keyframes loginSpin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
