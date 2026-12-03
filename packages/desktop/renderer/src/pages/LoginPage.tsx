import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  Laptop,
  Pencil,
  Server,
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
import { getLoginRedirectFrom, resolvePostLoginPath } from '../utils/loginRedirect';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

/** 飞书品牌色：第三方品牌标识，不随界面主题变化 */
const FEISHU_LOGO_COLORS = {
  teal: '#00D6B9', // ui-gate-allow: 飞书品牌图标色
  blue: '#3370FF', // ui-gate-allow: 飞书品牌图标色
  deepBlue: '#1456F0', // ui-gate-allow: 飞书品牌图标色
};

/** 只开放飞书登录时，飞书按钮作为唯一主按钮使用飞书品牌蓝（悬停不变色，与原样式一致） */
const FEISHU_PRIMARY_BUTTON_CLASS =
  'border-[#3370ff] bg-[#3370ff] text-primary-foreground hover:not-disabled:border-[#3370ff] hover:not-disabled:bg-[#3370ff]'; // ui-gate-allow: 飞书品牌按钮色

// 防止 React StrictMode 双重触发把一次性 feishu_ticket 重复提交消费
const consumedFeishuTickets = new Set<string>();

// 网页端飞书登录会整页跳到飞书授权页再回到 /login，路由 state 随之丢失，
// 所以跳转前把登录后要回到的地址暂存在本标签页，登录完成时取出（取出即清除）
const LOGIN_REDIRECT_STORAGE_KEY = 'bidmaster_login_redirect';

function rememberLoginRedirect(from: string) {
  try {
    sessionStorage.setItem(LOGIN_REDIRECT_STORAGE_KEY, from);
  } catch {
    // 存储不可用时只是登录后回到工作台
  }
}

function takeRememberedLoginRedirect(): string | null {
  try {
    const from = sessionStorage.getItem(LOGIN_REDIRECT_STORAGE_KEY);
    sessionStorage.removeItem(LOGIN_REDIRECT_STORAGE_KEY);
    return from;
  } catch {
    return null;
  }
}

function formatServerAddressForDisplay(apiBase: string): string {
  const trimmed = String(apiBase || '').trim();
  if (!trimmed) return '未设置';
  return trimmed.replace(/\/api\/?$/i, '');
}

function FeishuLogoIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4.2 5.2L15.4 10.7L11.2 14.3L4.2 5.2Z" fill={FEISHU_LOGO_COLORS.teal} />
      <path d="M4.2 5.2L11.2 14.3L8.2 18.8C6.1 15.1 4.6 10.6 4.2 5.2Z" fill={FEISHU_LOGO_COLORS.blue} />
      <path d="M19.8 8.3L11.2 14.3L8.2 18.8C12.8 18.5 16.9 15.6 19.8 8.3Z" fill={FEISHU_LOGO_COLORS.deepBlue} />
    </svg>
  );
}

export default function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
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

  // 被鉴权守卫拦截前原本要去的站内地址（路由 state 里带来的）
  const redirectFrom = getLoginRedirectFrom(location.state);

  const completeLogin = useCallback(
    (nextToken: string, nextUser: LoginUser) => {
      clearPollTimer();
      setDesktopPollSession(null);
      resetProjects();
      localStorage.setItem('bidmaster_token', nextToken);
      localStorage.setItem('bidmaster_user', JSON.stringify(nextUser));
      setToken(nextToken);
      setUser(nextUser);
      // 回到原本要去的路由（含查询参数）；从飞书授权页回来时路由 state 已丢失，取跳转前暂存的地址；都没有时去工作台
      const remembered = takeRememberedLoginRedirect();
      navigate(resolvePostLoginPath(redirectFrom ?? remembered), { replace: true });
    },
    [clearPollTimer, navigate, redirectFrom, resetProjects, setToken, setUser],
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
        if (redirectFrom) {
          rememberLoginRedirect(redirectFrom);
        }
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
      className={cn(
        'relative flex min-h-[100dvh] items-center justify-center overflow-x-hidden overflow-y-auto bg-background',
        isElectron
          ? 'px-4 pt-12 pb-8'
          : 'px-3.5 pt-5 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] md:px-4 md:py-8',
      )}
    >
      {/* Electron 无边框窗口：顶部拖拽条与窗口控制按钮（固定在窗口顶部，不随内容滚动） */}
      {isElectron && (
        <div className="bm-titlebar-drag fixed inset-x-0 top-0 z-sticky flex h-10 items-center justify-end">
          <WindowControls />
        </div>
      )}

      {/* 装饰性背景图与光晕：铺满窗口、不随内容滚动，叠放在登录卡片之下 */}
      <img className="pointer-events-none fixed inset-0 size-full object-cover" src={loginBgSrc} alt="" />

      <div className="pointer-events-none fixed inset-0" aria-hidden="true">
        <div className="absolute top-[12%] right-[10%] size-55 animate-login-float-1 rounded-full bg-radial from-primary/8 to-transparent to-70% motion-reduce:animate-none" />
        <div className="absolute bottom-[16%] left-[8%] size-45 animate-login-float-2 rounded-full bg-radial from-primary/6 to-transparent to-70% motion-reduce:animate-none" />
      </div>

      {/* 登录卡片 */}
      <div className="relative z-raised w-105 max-w-full animate-in rounded-xl border border-border/90 bg-card/98 px-5 py-6 shadow-xl backdrop-blur-lg fade-in-0 slide-in-from-bottom-[6px] md:p-8">
        {/* Brand Identity */}
        <div className="mb-6 text-center">
          <div
            className="mb-3 inline-flex size-12.5 items-center justify-center rounded-lg border bg-card p-1.5 shadow-sm"
          >
            <img
              className="w-full h-full object-contain"
              src={logoImg}
              alt="BidMaster Pro"
            />
          </div>
          <h1
            className="m-0 text-3xl font-bold tracking-tight text-foreground"
          >
            BidMaster Pro
          </h1>
          <p className="mt-1 mb-0 text-sm text-muted-foreground">
            全流程智能招投标平台
          </p>
        </div>

        {error && (
          <Alert variant="danger" className="mb-4">
            <AlertCircle />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {notice && !error && (
          <Alert variant="success" className="mb-4">
            <CheckCircle2 />
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}

        {/* Electron 远程服务器连接栏：展示当前地址并支持内联修改/切回本地单机，防止输错地址困死登录页 */}
        {isElectron && (
          <div
            className="mb-4 flex flex-col gap-2 rounded-lg border bg-muted/50 px-3 py-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <Server className="size-3.5 shrink-0 text-primary" />
                <span
                  className="truncate text-xs text-muted-foreground"
                  title={formatServerAddressForDisplay(currentApiBase)}
                >
                  服务器：{formatServerAddressForDisplay(currentApiBase)}
                </span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => {
                  setEditingServer((prev) => !prev);
                  setServerError('');
                  setServerDraftUrl(formatServerAddressForDisplay(currentApiBase));
                }}
                disabled={serverSaving || switchingLocal}
                className="shrink-0 h-6 px-1.5 py-0 text-xs text-primary hover:not-disabled:text-primary"
              >
                <Pencil />
                <span>{editingServer ? '收起' : '修改地址'}</span>
              </Button>
            </div>

            {editingServer && (
              <div className="flex flex-col gap-2 border-t border-t-border pt-1.5">
                <Input
                  size="sm"
                  type="text"
                  value={serverDraftUrl}
                  onChange={(e) => {
                    setServerDraftUrl(e.target.value);
                    if (serverError) setServerError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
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
                  className="bg-card"
                />
                {serverError && (
                  <div className="text-2xs leading-normal text-destructive">
                    {serverError}
                  </div>
                )}
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setEditingServer(false);
                      setServerError('');
                    }}
                    disabled={serverSaving}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => void handleUpdateRemoteServer()}
                    disabled={serverSaving || !serverDraftUrl.trim()}
                  >
                    {serverSaving && <Spinner className="size-3" aria-hidden="true" />}
                    <span>{serverSaving ? '连接中...' : '保存并连接'}</span>
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {feishuExchanging && (
          <Alert variant="info" className="mb-4">
            <Spinner aria-hidden="true" />
            <AlertDescription>飞书授权成功，正在验证并进入工作台...</AlertDescription>
          </Alert>
        )}

        {/* 认证方式探测完成前不渲染登录表单，避免只开飞书时密码表单先出现再消失 */}
        {!providersLoaded && (
          <div
            className="flex justify-center px-0 py-10"
            role="status"
            aria-label="正在获取登录方式"
          >
            <Spinner className="size-5 text-primary" aria-hidden="true" />
          </div>
        )}

        {/* 飞书 OAuth 2.0 登录入口 */}
        {providersLoaded && feishuEnabled && (
          <div className={cn(passwordEnabled ? 'mb-5' : 'mb-1.5')}>
            {desktopPollSession ? (
              <div
                className="rounded-lg border border-primary-border bg-primary-soft p-4 text-center"
              >
                <div
                  className="mb-1.5 inline-flex items-center gap-2 text-sm font-semibold text-primary"
                >
                  <Spinner className="size-4" aria-hidden="true" />
                  <span>正在等待浏览器完成飞书授权...</span>
                </div>
                <p className="mx-0 mt-0 mb-3 text-xs leading-normal text-muted-foreground">
                  请在已打开的系统浏览器中完成飞书扫码或授权确认，完成后本窗口将自动登录。
                </p>
                <div className="flex flex-wrap justify-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => {
                      if (window.electronAPI?.openExternal) {
                        void window.electronAPI.openExternal(desktopPollSession.authorizeUrl);
                      } else {
                        window.open(desktopPollSession.authorizeUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                  >
                    <ExternalLink />
                    <span>重新打开授权页</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={handleCancelDesktopPoll}
                  >
                    取消
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                variant={passwordEnabled ? 'secondary' : 'primary'}
                size="lg"
                type="button"
                onClick={() => void handleFeishuLogin()}
                disabled={feishuLoading || loading || switchingLocal}
                className={cn(
                  'w-full gap-2 font-semibold',
                  passwordEnabled ? 'text-foreground' : FEISHU_PRIMARY_BUTTON_CLASS,
                )}
              >
                {feishuLoading ? <Spinner aria-hidden="true" /> : <FeishuLogoIcon className="size-4.25" />}
                <span>{feishuLoading ? '正在连接飞书登录...' : '使用飞书登录'}</span>
              </Button>
            )}
          </div>
        )}

        {providersLoaded && feishuEnabled && passwordEnabled && (
          <div
            className="mx-0 my-4 flex items-center gap-3 text-xs text-muted-foreground"
          >
            <span className="h-0.25 flex-1 bg-border" />
            <span>或使用账号密码登录</span>
            <span className="h-0.25 flex-1 bg-border" />
          </div>
        )}

        {providersLoaded && passwordEnabled && (
          <form onSubmit={handleLogin}>
            <div className="mb-4">
              <label className="mb-1.5 block text-sm font-medium text-body" htmlFor="login-email">
                邮箱
              </label>
              <Input
                size="lg"
                id="login-email"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="请输入账号邮箱"
                required
              />
            </div>

            <div className="mb-5">
              <label className="mb-1.5 block text-sm font-medium text-body" htmlFor="login-password">
                密码
              </label>
              {/* 与上方 lg 尺寸的邮箱输入框同高、同字号 */}
              <InputGroup className="h-9.5">
                <InputGroupInput
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入登录密码"
                  required
                  className="px-3.25 md:text-base"
                />
                <InputGroupAddon align="inline-end">
                  <Tooltip content={showPassword ? '隐藏密码' : '显示密码'}>
                    <InputGroupButton
                      size="icon-xs"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    >
                      {showPassword ? <EyeOff /> : <Eye />}
                    </InputGroupButton>
                  </Tooltip>
                </InputGroupAddon>
              </InputGroup>
            </div>

            <Button
              variant="primary"
              size="lg"
              type="submit"
              disabled={loading || feishuLoading || switchingLocal}
              className="w-full"
            >
              {loading && <Spinner className="size-4" aria-hidden="true" />}
              <span>{loading ? '登录中...' : '登 录'}</span>
            </Button>
          </form>
        )}

        {isElectron && (
          <div className="mt-3.5 text-center">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => void handleReturnToLocalMode()}
              disabled={switchingLocal || loading}
              className="text-xs text-muted-foreground hover:not-disabled:text-muted-foreground"
            >
              {switchingLocal ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <Laptop />
              )}
              <span>{switchingLocal ? '正在切回本地单机模式...' : '返回本地单机模式'}</span>
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
