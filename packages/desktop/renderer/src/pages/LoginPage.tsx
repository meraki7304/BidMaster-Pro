import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Laptop,
  Loader2,
  Pencil,
  Server,
  ShieldCheck,
} from 'lucide-react';
import logoImg from '../assets/logo.png';
import WindowControls from '../components/layout/WindowControls';
import {
  authApi,
  checkHealth,
  getApiBase,
  getApiErrorMessage,
  isElectronApp,
  isLocalApiBase,
  normalizeApiBase,
  setApiBase,
  subscribeApiBase,
  type LoginUser,
} from '../services/api';
import { DEFAULT_LOCAL_USER, useAppStore } from '../stores/appStore';
import { useResponsive } from '../hooks/useResponsive';

// 防止 React StrictMode 双重触发把一次性 feishu_ticket 重复提交消费
const consumedFeishuTickets = new Set<string>();

function formatServerAddressForDisplay(apiBase: string): string {
  const trimmed = String(apiBase || '').trim();
  if (!trimmed) return '未设置';
  return trimmed.replace(/\/api\/?$/i, '');
}

function FeishuLogoIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4.2 5.2L15.4 10.7L11.2 14.3L4.2 5.2Z"
        fill="#00D6B9"
      />
      <path
        d="M4.2 5.2L11.2 14.3L8.2 18.8C6.1 15.1 4.6 10.6 4.2 5.2Z"
        fill="#3370FF"
      />
      <path
        d="M19.8 8.3L11.2 14.3L8.2 18.8C12.8 18.5 16.9 15.6 19.8 8.3Z"
        fill="#1456F0"
      />
    </svg>
  );
}

export default function LoginPage() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const { setUser, setToken, setAuthRequired, setDbType, resetProjects, logout } = useAppStore();

  const isElectron = isElectronApp();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [feishuLoading, setFeishuLoading] = useState(false);
  const [feishuExchanging, setFeishuExchanging] = useState(false);
  const [switchingLocal, setSwitchingLocal] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Electron 远程服务器地址展示与内联修改状态
  const [currentApiBase, setCurrentApiBase] = useState<string>(() => getApiBase());
  const [editingServer, setEditingServer] = useState(false);
  const [serverDraftUrl, setServerDraftUrl] = useState<string>(() =>
    formatServerAddressForDisplay(getApiBase()),
  );
  const [serverSaving, setServerSaving] = useState(false);
  const [serverError, setServerError] = useState('');

  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [passwordEnabled, setPasswordEnabled] = useState(true);
  const [feishuEnabled, setFeishuEnabled] = useState(false);

  // Electron 远程模式系统浏览器登录轮询状态
  const [desktopPollSession, setDesktopPollSession] = useState<{
    state: string;
    pollSecret: string;
    authorizeUrl: string;
  } | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const completeLogin = useCallback(
    (nextToken: string, nextUser: LoginUser) => {
      clearPollTimer();
      setDesktopPollSession(null);
      resetProjects();
      localStorage.setItem('bidmaster_token', nextToken);
      localStorage.setItem('bidmaster_user', JSON.stringify(nextUser));
      setToken(nextToken);
      setUser(nextUser);
      navigate('/dashboard', { replace: true });
    },
    [clearPollTimer, navigate, resetProjects, setToken, setUser],
  );

  // 同步当前连接的服务器地址（Electron 远程模式下支持就地查看与修改）
  useEffect(() => {
    const unsubscribe = subscribeApiBase((nextBase) => {
      setCurrentApiBase(nextBase);
      if (!isLocalApiBase(nextBase)) {
        setServerDraftUrl(formatServerAddressForDisplay(nextBase));
      }
    });
    if (isElectron && window.electronAPI?.getConfig) {
      window.electronAPI
        .getConfig()
        .then((cfg) => {
          if (!isMountedRef.current || !cfg) return;
          const base = cfg.effectiveApiBase || getApiBase();
          setCurrentApiBase(base);
          setServerDraftUrl(
            cfg.remoteApiUrl
              ? formatServerAddressForDisplay(cfg.remoteApiUrl)
              : formatServerAddressForDisplay(base),
          );
        })
        .catch(() => undefined);
    }
    return unsubscribe;
  }, [isElectron]);

  // 探测服务端开放的认证方式（邮箱密码 / 飞书 OAuth2），切换服务器地址后自动重新探测
  useEffect(() => {
    let cancelled = false;
    setProvidersLoaded(false);
    authApi
      .getProviders()
      .then((res) => {
        if (cancelled) return;
        setPasswordEnabled(res.data?.password_enabled !== false);
        setFeishuEnabled(Boolean(res.data?.feishu_enabled));
      })
      .catch(() => {
        if (cancelled) return;
        setPasswordEnabled(true);
        setFeishuEnabled(false);
      })
      .finally(() => {
        if (!cancelled) {
          setProvidersLoaded(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentApiBase]);

  // 处理飞书 OAuth2 回调参数（Web 端一次性 ticket 兑换或错误展示）
  useEffect(() => {
    const feishuError = (searchParams.get('feishu_error') || '').trim();
    const feishuTicket = (searchParams.get('feishu_ticket') || '').trim();

    if (feishuError) {
      setError(feishuError);
      const next = new URLSearchParams(searchParams);
      next.delete('feishu_error');
      setSearchParams(next, { replace: true });
      return;
    }

    if (feishuTicket) {
      if (consumedFeishuTickets.has(feishuTicket)) {
        return;
      }
      consumedFeishuTickets.add(feishuTicket);

      // 立即从地址栏移除一次性票据，避免滞留浏览器历史记录；
      // 注意：不能在当前 effect 的 cleanup 里取消异步兑换，因为 setSearchParams 会立刻触发本 effect 重跑
      const next = new URLSearchParams(searchParams);
      next.delete('feishu_ticket');
      setSearchParams(next, { replace: true });

      setError('');
      setFeishuLoading(true);
      setFeishuExchanging(true);
      authApi
        .exchangeFeishuTicket(feishuTicket)
        .then((res) => {
          if (!isMountedRef.current) return;
          completeLogin(res.data.token, res.data.user);
        })
        .catch((err: unknown) => {
          if (!isMountedRef.current) return;
          setError(getApiErrorMessage(err, '飞书登录验证失败，请重试'));
          setFeishuLoading(false);
          setFeishuExchanging(false);
        });
    }
  }, [completeLogin, searchParams, setSearchParams]);

  // Electron 远程模式轮询飞书授权结果
  useEffect(() => {
    if (!desktopPollSession) {
      clearPollTimer();
      return;
    }
    let cancelled = false;
    let inFlight = false;

    const pollOnce = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await authApi.pollFeishuLogin(
          desktopPollSession.state,
          desktopPollSession.pollSecret,
        );
        if (cancelled) return;
        const data = res.data;
        if (data.status === 'completed' && data.token && data.user) {
          completeLogin(data.token, data.user);
          return;
        }
        if (data.status === 'failed' || data.status === 'expired') {
          clearPollTimer();
          setDesktopPollSession(null);
          setFeishuLoading(false);
          setError(data.detail || '飞书登录未完成，请重试');
        }
      } catch (err: unknown) {
        if (cancelled) return;
        clearPollTimer();
        setDesktopPollSession(null);
        setFeishuLoading(false);
        setError(getApiErrorMessage(err, '获取飞书登录状态失败，请重试'));
      } finally {
        inFlight = false;
      }
    };

    pollTimerRef.current = window.setInterval(() => {
      void pollOnce();
    }, 2000);

    return () => {
      cancelled = true;
      clearPollTimer();
    };
  }, [clearPollTimer, completeLogin, desktopPollSession]);

  useEffect(() => {
    return () => {
      clearPollTimer();
    };
  }, [clearPollTimer]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const res = await authApi.login(email.trim(), password);
      const { token: nextToken, user: nextUser } = res.data;
      completeLogin(nextToken, nextUser);
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, '登录失败，请检查网络连接或服务端状态'));
    } finally {
      setLoading(false);
    }
  };

  const handleFeishuLogin = async () => {
    if (feishuLoading || loading || switchingLocal) return;
    setError('');
    setFeishuLoading(true);
    try {
      const clientType = isElectron ? 'desktop' : 'web';
      const res = await authApi.startFeishuLogin(clientType);
      const { authorize_url: authorizeUrl, state, poll_secret: pollSecret } = res.data;

      if (isElectron && pollSecret) {
        setDesktopPollSession({ state, pollSecret, authorizeUrl });
        if (window.electronAPI?.openExternal) {
          await window.electronAPI.openExternal(authorizeUrl);
        } else {
          window.open(authorizeUrl, '_blank', 'noopener,noreferrer');
        }
      } else {
        window.location.assign(authorizeUrl);
      }
    } catch (err: unknown) {
      setFeishuLoading(false);
      setDesktopPollSession(null);
      setError(getApiErrorMessage(err, '发起飞书登录失败，请检查服务端配置'));
    }
  };

  const handleCancelDesktopPoll = () => {
    clearPollTimer();
    setDesktopPollSession(null);
    setFeishuLoading(false);
  };

  const handleUpdateRemoteServer = async () => {
    if (!window.electronAPI?.saveConfig || serverSaving) return;
    const raw = serverDraftUrl.trim();
    if (!raw) {
      setServerError('请输入服务器地址（例如 http://192.168.1.100:8000）');
      return;
    }
    const normalized = normalizeApiBase(raw);
    try {
      const parsed = new URL(normalized);
      if (!parsed.hostname) {
        setServerError('服务器地址格式无效，请检查 IP 或域名');
        return;
      }
    } catch {
      setServerError('服务器地址格式无效，请检查协议、IP/域名与端口');
      return;
    }

    setServerError('');
    setError('');
    setNotice('');
    setServerSaving(true);
    clearPollTimer();
    setDesktopPollSession(null);
    setFeishuLoading(false);

    try {
      const saved = await window.electronAPI.saveConfig({
        mode: 'remote',
        remoteApiUrl: raw,
      });
      const applied = setApiBase(saved.effectiveApiBase || normalized);
      setCurrentApiBase(applied);
      setServerDraftUrl(formatServerAddressForDisplay(applied));
      logout();

      try {
        const health = await checkHealth(applied);
        if (!isMountedRef.current) return;
        const resolvedDb = health.db_type || 'postgresql';
        const nextAuthRequired =
          typeof health.auth_required === 'boolean'
            ? health.auth_required
            : resolvedDb.toLowerCase() !== 'sqlite';
        setDbType(resolvedDb);
        setAuthRequired(nextAuthRequired);
        if (!nextAuthRequired) {
          setUser(DEFAULT_LOCAL_USER);
          navigate('/dashboard', { replace: true });
          return;
        }
        setEditingServer(false);
        setNotice(`已连接至新服务器（${formatServerAddressForDisplay(applied)}），请登录`);
      } catch (probeErr: unknown) {
        if (!isMountedRef.current) return;
        setServerError(
          `服务器地址已更新，但暂无法连通目标服务：${getApiErrorMessage(probeErr, '请检查地址是否正确或服务端是否已启动')}`,
        );
      }
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      setServerError(getApiErrorMessage(err, '保存服务器地址失败'));
    } finally {
      if (isMountedRef.current) {
        setServerSaving(false);
      }
    }
  };

  const handleReturnToLocalMode = async () => {
    if (!window.electronAPI?.saveConfig || switchingLocal) return;
    clearPollTimer();
    setDesktopPollSession(null);
    setFeishuLoading(false);
    setError('');
    setNotice('');
    setServerError('');
    setSwitchingLocal(true);
    try {
      const saved = await window.electronAPI.saveConfig({ mode: 'local' });
      const status = saved.backendStatus || (await window.electronAPI.getBackendStatus());
      const nextBase = status.apiBase || saved.effectiveApiBase;
      logout();
      setApiBase(nextBase);
      setDbType('sqlite');
      setAuthRequired(false);
      setUser(DEFAULT_LOCAL_USER);
      navigate('/dashboard', { replace: true });
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, '切换回本地单机模式失败'));
    } finally {
      setSwitchingLocal(false);
    }
  };

  const loginBgSrc = `${import.meta.env.BASE_URL}login-bg.svg`;

  return (
    <div
      style={{
        minHeight: '100dvh',
        position: 'relative',
        overflowY: 'auto',
        overflowX: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isElectron
          ? '48px 16px 28px'
          : isMobile
            ? '20px 14px calc(24px + env(safe-area-inset-bottom, 0px))'
            : '28px 16px',
        background: 'var(--color-bg)',
      }}
    >
      {/* Integrated Frameless Titlebar Drag Strip & Window Controls (Electron only) */}
      {isElectron && (
        <div
          className="bm-titlebar-drag"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            height: '40px',
            zIndex: 50,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
          }}
        >
          <WindowControls height="40px" />
        </div>
      )}

      {/* Subtle SVG Background */}
      <img
        src={loginBgSrc}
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
          width: '420px',
          maxWidth: '100%',
          background: 'rgba(255, 255, 255, 0.98)',
          borderRadius: '16px',
          padding: isMobile ? '24px 20px' : '32px 34px',
          border: '1px solid rgba(226, 232, 240, 0.9)',
          boxShadow: '0 20px 50px rgba(15, 23, 42, 0.22), 0 4px 12px rgba(15, 23, 42, 0.08)',
          position: 'relative',
          zIndex: 10,
          backdropFilter: 'blur(16px)',
        }}
      >
        {/* Brand Identity */}
        <div style={{ textAlign: 'center', marginBottom: '26px' }}>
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

        {error && (
          <div className="bm-callout bm-callout-danger" style={{ marginBottom: '16px' }}>
            <AlertCircle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{error}</span>
          </div>
        )}

        {notice && !error && (
          <div className="bm-callout bm-callout-success" style={{ marginBottom: '16px' }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{notice}</span>
          </div>
        )}

        {/* Electron 远程服务器连接栏：展示当前地址并支持内联修改/切回本地单机，防止输错地址困死登录页 */}
        {isElectron && (
          <div
            style={{
              marginBottom: '16px',
              padding: '10px 12px',
              borderRadius: '10px',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
                <Server size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={formatServerAddressForDisplay(currentApiBase)}
                >
                  服务器：{formatServerAddressForDisplay(currentApiBase)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setEditingServer((prev) => !prev);
                  setServerError('');
                  setServerDraftUrl(formatServerAddressForDisplay(currentApiBase));
                }}
                disabled={serverSaving || switchingLocal}
                className="bm-btn bm-btn-ghost bm-btn-sm"
                style={{ height: '24px', padding: '0 6px', fontSize: '12px', color: 'var(--color-primary)', flexShrink: 0 }}
              >
                <Pencil size={11} />
                <span>{editingServer ? '收起' : '修改地址'}</span>
              </button>
            </div>

            {editingServer && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '6px', borderTop: '1px solid var(--color-border)' }}>
                <input
                  type="text"
                  value={serverDraftUrl}
                  onChange={(e) => {
                    setServerDraftUrl(e.target.value);
                    if (serverError) setServerError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !serverSaving) {
                      e.preventDefault();
                      void handleUpdateRemoteServer();
                    } else if (e.key === 'Escape' && !serverSaving) {
                      setEditingServer(false);
                      setServerError('');
                    }
                  }}
                  placeholder="例如：http://192.168.1.100:8000"
                  aria-label="远程服务器地址"
                  className="bm-input bm-input-sm"
                  style={{ background: 'var(--color-surface)' }}
                />
                {serverError && (
                  <div style={{ fontSize: '11.5px', color: 'var(--color-danger)', lineHeight: 1.45 }}>
                    {serverError}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingServer(false);
                      setServerError('');
                    }}
                    disabled={serverSaving}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleUpdateRemoteServer()}
                    disabled={serverSaving || !serverDraftUrl.trim()}
                    className="bm-btn bm-btn-primary bm-btn-sm"
                  >
                    {serverSaving && <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />}
                    <span>{serverSaving ? '连接中...' : '保存并连接'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {feishuExchanging && (
          <div
            className="bm-callout"
            style={{
              marginBottom: '16px',
              background: '#eff6ff',
              borderColor: '#bfdbfe',
              color: '#1d4ed8',
              alignItems: 'center',
            }}
          >
            <Loader2 size={15} style={{ flexShrink: 0, animation: 'spin 1s linear infinite' }} />
            <span>飞书授权成功，正在验证并进入工作台...</span>
          </div>
        )}

        {/* 飞书 OAuth 2.0 登录入口 */}
        {feishuEnabled && (
          <div style={{ marginBottom: passwordEnabled ? '18px' : '6px' }}>
            {desktopPollSession ? (
              <div
                style={{
                  border: '1px solid #bfdbfe',
                  background: '#eff6ff',
                  borderRadius: '12px',
                  padding: '16px',
                  textAlign: 'center',
                }}
              >
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '13.5px',
                    fontWeight: 600,
                    color: '#1d4ed8',
                    marginBottom: '6px',
                  }}
                >
                  <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                  <span>正在等待浏览器完成飞书授权...</span>
                </div>
                <p style={{ fontSize: '12px', color: '#475569', margin: '0 0 12px', lineHeight: 1.5 }}>
                  请在已打开的系统浏览器中完成飞书扫码或授权确认，完成后本窗口将自动登录。
                </p>
                <div style={{ display: 'flex', justifyContent: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.electronAPI?.openExternal) {
                        void window.electronAPI.openExternal(desktopPollSession.authorizeUrl);
                      } else {
                        window.open(desktopPollSession.authorizeUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <ExternalLink size={13} />
                    <span>重新打开授权页</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCancelDesktopPoll}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void handleFeishuLogin()}
                disabled={feishuLoading || loading || switchingLocal}
                className={passwordEnabled ? 'bm-btn bm-btn-secondary bm-btn-lg' : 'bm-btn bm-btn-primary bm-btn-lg'}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  gap: '8px',
                  ...(passwordEnabled
                    ? {
                        borderColor: '#cbd5e1',
                        background: '#ffffff',
                        color: '#0f172a',
                        fontWeight: 600,
                      }
                    : {
                        background: '#3370ff',
                        borderColor: '#3370ff',
                        color: '#ffffff',
                        fontWeight: 600,
                      }),
                }}
              >
                {feishuLoading ? (
                  <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
                ) : (
                  <FeishuLogoIcon size={17} />
                )}
                <span>{feishuLoading ? '正在连接飞书登录...' : '使用飞书登录'}</span>
              </button>
            )}

            {!passwordEnabled && providersLoaded && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  marginTop: '12px',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                }}
              >
                <ShieldCheck size={13} color="var(--color-primary)" />
                <span>已启用企业飞书统一身份认证</span>
              </div>
            )}
          </div>
        )}

        {feishuEnabled && passwordEnabled && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              margin: '16px 0',
              color: 'var(--color-text-muted)',
              fontSize: '12px',
            }}
          >
            <span style={{ flex: 1, height: '1px', background: 'var(--color-border)' }} />
            <span>或使用账号密码登录</span>
            <span style={{ flex: 1, height: '1px', background: 'var(--color-border)' }} />
          </div>
        )}

        {passwordEnabled && (
          <form onSubmit={handleLogin}>
            <div style={{ marginBottom: '16px' }}>
              <label className="bm-label" htmlFor="login-email">
                邮箱
              </label>
              <input
                id="login-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="请输入账号邮箱"
                required
                className="bm-input bm-input-lg"
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label className="bm-label" htmlFor="login-password">
                密码
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入登录密码"
                  required
                  className="bm-input bm-input-lg"
                  style={{ paddingRight: '38px' }}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  title={showPassword ? '隐藏密码' : '显示密码'}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{
                    position: 'absolute',
                    right: '5px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    width: '28px',
                    height: '28px',
                  }}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading || feishuLoading || switchingLocal}
              className="bm-btn bm-btn-primary bm-btn-lg"
              style={{ width: '100%' }}
            >
              {loading && <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />}
              <span>{loading ? '登录中...' : '登 录'}</span>
            </button>
          </form>
        )}

        {isElectron && (
          <div style={{ marginTop: '14px', textAlign: 'center' }}>
            <button
              type="button"
              onClick={() => void handleReturnToLocalMode()}
              disabled={switchingLocal || loading}
              className="bm-btn bm-btn-ghost bm-btn-sm"
              style={{ color: 'var(--color-text-secondary)', fontSize: '12.5px' }}
            >
              {switchingLocal ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Laptop size={13} />
              )}
              <span>{switchingLocal ? '正在切回本地单机模式...' : '返回本地单机模式'}</span>
            </button>
          </div>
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
