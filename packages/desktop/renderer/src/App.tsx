import { useCallback, useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, RefreshCw, Server } from 'lucide-react';
import AppLayout from './components/layout/AppLayout';
import { TooltipProvider } from '@/components/ui/tooltip';
import DashboardPage from './pages/DashboardPage';
import InterpretPage from './pages/InterpretPage';
import GeneratePage from './pages/GeneratePage';
import ExportPage from './pages/ExportPage';
import CheckPage from './pages/CheckPage';
import FormatPage from './pages/FormatPage';
import TemplateFillerPage from './pages/TemplateFillerPage';
import KnowledgePage from './pages/KnowledgePage';
import NewsPage from './pages/NewsPage';
import SettingsPage from './pages/SettingsPage';
import AdminConsolePage from './pages/AdminConsolePage';
import LoginPage from './pages/LoginPage';
import { DEFAULT_LOCAL_USER, useAppStore } from './stores/appStore';
import { getProjectWorkflowState, type WorkflowStepNumber } from './utils/workflow';
import { getLoginRedirectFrom, resolvePostLoginPath } from './utils/loginRedirect';
import {
  authApi,
  checkHealth,
  getApiBase,
  getApiErrorMessage,
  getValidStoredToken,
  isElectronApp,
  isLocalApiBase,
  setApiBase,
  subscribeApiBase,
  type BackendStatus,
  type HealthCheckResponse,
} from './services/api';
import { ConfirmDialogHost } from '@/components/common/ConfirmDialog';
import PageContainer from '@/components/common/PageContainer';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Toaster } from '@/components/ui/sonner';
import { Spinner } from '@/components/ui/spinner';

type ExtendedElectronAPI = NonNullable<Window['electronAPI']> & {
  onBackendStatusChange?: (callback: (status: BackendStatus) => void) => (() => void) | void;
};

function formatFriendlyBackendError(rawError?: string | null): string {
  const msg = String(rawError || '').trim();
  if (!msg) {
    return '本地服务启动异常或已意外退出，请点击右侧「一键重启本地服务」尝试恢复。';
  }
  if (/timeout|超时/i.test(msg)) {
    return '本地服务启动超时（25 秒内未响应），可能是首次启动较慢或端口被占用，请点击「一键重启本地服务」重试。';
  }
  if (/ENOENT|无法启动本地后端进程/i.test(msg)) {
    return `本地服务程序未能启动：${msg}`;
  }
  return msg;
}

function useBackendAuthSync() {
  const [apiBase, setCurrentApiBase] = useState<string>(() => getApiBase());
  const [localBackendError, setLocalBackendError] = useState<string | null>(null);
  const [restartingBackend, setRestartingBackend] = useState(false);
  // 网页端是否已经确定后端的鉴权模式（是否需要登录）。浏览器里 authRequired 初始按“需要登录”处理，
  // 要等 /api/health 返回才知道真实模式；确定之前不做登录跳转，否则刷新或打开深层链接会丢失原路由。
  // 桌面端沿用原有的启动流程，不等待。
  const [authModeResolved, setAuthModeResolved] = useState(
    () => isElectronApp() || !useAppStore.getState().authRequired,
  );
  const configSyncedRef = useRef(false);
  const mountedRef = useRef(true);
  const restartPollTimerRef = useRef<number | null>(null);

  const clearRestartPollTimer = useCallback(() => {
    if (restartPollTimerRef.current !== null) {
      window.clearInterval(restartPollTimerRef.current);
      restartPollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRestartPollTimer();
    };
  }, [clearRestartPollTimer]);

  useEffect(() => {
    return subscribeApiBase((nextBase) => {
      setCurrentApiBase(nextBase);
      if (!isLocalApiBase(nextBase)) {
        setLocalBackendError(null);
      }
    });
  }, []);

  const applyHealthResult = useCallback((data: HealthCheckResponse, targetBase: string) => {
    if (!mountedRef.current) return;
    const isLocalTarget = isLocalApiBase(targetBase);
    const resolvedDbType = data.db_type || (isLocalTarget ? 'sqlite' : 'postgresql');
    const required =
      typeof data.auth_required === 'boolean'
        ? data.auth_required
        : resolvedDbType.toLowerCase() !== 'sqlite';

    if (isLocalTarget) {
      setLocalBackendError(null);
    }

    const store = useAppStore.getState();
    store.setAuthRequired(required);
    store.setDbType(resolvedDbType);
    setAuthModeResolved(true);

    if (!required) {
      if (!store.user) {
        store.setUser(DEFAULT_LOCAL_USER);
      }
      authApi
        .me()
        .then((res) => {
          if (!mountedRef.current) return;
          const latest = useAppStore.getState();
          if (!latest.authRequired && res.data?.id) {
            latest.setUser(res.data);
          }
        })
        .catch(() => {
          if (!mountedRef.current) return;
          const latest = useAppStore.getState();
          if (!latest.authRequired && !latest.user) {
            latest.setUser(DEFAULT_LOCAL_USER);
          }
        });
    } else if (!store.token && !getValidStoredToken() && store.user) {
      store.setUser(null);
    } else if (store.token || getValidStoredToken()) {
      // 鉴权模式下刷新最新用户信息与权限码，停用或会话吊销时由 401 拦截器自动退出
      authApi
        .me()
        .then((res) => {
          if (!mountedRef.current) return;
          const latest = useAppStore.getState();
          if (latest.authRequired && res.data?.id) {
            latest.setUser(res.data);
            try {
              localStorage.setItem('bidmaster_user', JSON.stringify(res.data));
            } catch {
              // 忽略存储异常
            }
          }
        })
        .catch(() => undefined);
    }

    const latest = useAppStore.getState();
    const hasValidToken = Boolean(latest.token || getValidStoredToken());
    if (
      (!required || hasValidToken) &&
      (!latest.projectsLoaded || Boolean(latest.projectsError))
    ) {
      void latest.refreshProjects().catch(() => undefined);
    }
  }, []);

  // 监听主进程主动推送的后端状态变更（含运行中意外崩溃与重启恢复）
  useEffect(() => {
    const electronApi = window.electronAPI as ExtendedElectronAPI | undefined;
    if (!electronApi?.onBackendStatusChange) return;
    const unsubscribe = electronApi.onBackendStatusChange((status) => {
      if (!mountedRef.current || !status) return;
      if (status.mode !== 'local') {
        setLocalBackendError(null);
        return;
      }
      let nextBase = getApiBase();
      if (status.apiBase) {
        nextBase = setApiBase(status.apiBase);
      }
      if (status.state === 'error') {
        setLocalBackendError(formatFriendlyBackendError(status.error));
      } else if (status.state === 'running' || status.state === 'external') {
        setLocalBackendError(null);
        if (status.health && typeof status.health.auth_required === 'boolean') {
          applyHealthResult(status.health, nextBase);
        } else {
          void checkHealth(nextBase)
            .then((data) => applyHealthResult(data, nextBase))
            .catch(() => undefined);
        }
      }
    });
    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [applyHealthResult]);

  useEffect(() => {
    let cancelled = false;
    let intervalId: number | null = null;
    let timeoutId: number | null = null;

    const clearTimers = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const probe = async () => {
      let targetBase = apiBase;

      if (!configSyncedRef.current && window.electronAPI?.getConfig) {
        configSyncedRef.current = true;
        try {
          const cfg = await window.electronAPI.getConfig();
          if (cancelled) return;
          if (cfg?.effectiveApiBase) {
            const applied = setApiBase(cfg.effectiveApiBase);
            targetBase = applied;
            if (applied !== apiBase) {
              return;
            }
          }
        } catch {
          // 回退到当前 apiBase
        }
      }

      if (window.electronAPI?.getBackendStatus && isLocalApiBase(targetBase)) {
        try {
          const status = await window.electronAPI.getBackendStatus();
          if (cancelled) return;
          if (status.mode === 'local') {
            if (status.apiBase) {
              const syncedBase = setApiBase(status.apiBase);
              targetBase = syncedBase;
            }
            if (status.state === 'error') {
              setLocalBackendError(formatFriendlyBackendError(status.error));
              return;
            }
            if (
              (status.state === 'running' || status.state === 'external') &&
              status.health &&
              typeof status.health.auth_required === 'boolean'
            ) {
              setLocalBackendError(null);
              applyHealthResult(status.health, targetBase);
              return;
            }

            if (status.state === 'starting') {
              const store = useAppStore.getState();
              store.setAuthRequired(false);
              if (!store.user) {
                store.setUser(DEFAULT_LOCAL_USER);
              }
              let attempts = 0;
              intervalId = window.setInterval(async () => {
                attempts += 1;
                try {
                  const nextStatus = await window.electronAPI!.getBackendStatus();
                  if (cancelled) {
                    clearTimers();
                    return;
                  }
                  if (nextStatus.mode === 'local' && nextStatus.apiBase) {
                    targetBase = setApiBase(nextStatus.apiBase);
                  }
                  if (nextStatus.state === 'running' || nextStatus.state === 'external') {
                    clearTimers();
                    setLocalBackendError(null);
                    if (nextStatus.health && typeof nextStatus.health.auth_required === 'boolean') {
                      applyHealthResult(nextStatus.health, targetBase);
                    } else {
                      try {
                        const data = await checkHealth(targetBase);
                        applyHealthResult(data, targetBase);
                      } catch {
                        // 保持当前默认状态
                      }
                    }
                    return;
                  }
                  if (nextStatus.state === 'error') {
                    clearTimers();
                    setLocalBackendError(formatFriendlyBackendError(nextStatus.error));
                    return;
                  }
                  if (nextStatus.state !== 'starting' || attempts >= 25) {
                    clearTimers();
                    try {
                      const data = await checkHealth(targetBase);
                      applyHealthResult(data, targetBase);
                    } catch {
                      if (!cancelled) {
                        setLocalBackendError(
                          nextStatus.error
                            ? formatFriendlyBackendError(nextStatus.error)
                            : '本地服务启动超时，暂未就绪，请点击「一键重启本地服务」重试。',
                        );
                      }
                    }
                  }
                } catch {
                  if (attempts >= 25) {
                    clearTimers();
                  }
                }
              }, 1000);
              return;
            }
          }
        } catch {
          // 回退到直接探测 /api/health
        }
      }

      // 本地桌面端或同源浏览器（targetBase 为 /api 或 127.0.0.1）探测失败时允许重试，
      // 绝不因为后端尚在启动或短暂网络抖动就误判为 authRequired=true 并踢出到登录页。
      const isLocalTarget = isLocalApiBase(targetBase);
      const isExplicitRemoteDesktop = isElectronApp() && !isLocalTarget;
      const tryCheckHealth = async (retriesLeft: number): Promise<void> => {
        if (cancelled) return;
        try {
          const data = await checkHealth(targetBase);
          applyHealthResult(data, targetBase);
        } catch {
          if (cancelled) return;
          if (retriesLeft > 0 && isLocalTarget) {
            timeoutId = window.setTimeout(() => {
              void tryCheckHealth(retriesLeft - 1);
            }, 1500);
            return;
          }
          if (isExplicitRemoteDesktop) {
            useAppStore.getState().setAuthRequired(true);
          } else if (isElectronApp() && isLocalTarget) {
            setLocalBackendError('当前无法连接到本地内置服务，请点击「一键重启本地服务」恢复。');
          }
          // 探测已放弃：沿用当前的鉴权模式判断，不再等待
          setAuthModeResolved(true);
        }
      };

      await tryCheckHealth(isLocalTarget ? 4 : 0);
    };

    void probe();

    return () => {
      cancelled = true;
      clearTimers();
    };
  }, [apiBase, applyHealthResult]);

  const handleRestartLocalBackend = useCallback(async () => {
    if (!window.electronAPI?.restartBackend || restartingBackend) return;
    clearRestartPollTimer();
    setRestartingBackend(true);
    try {
      const status = await window.electronAPI.restartBackend();
      if (!mountedRef.current) return;
      let nextBase = getApiBase();
      if (status.mode === 'local' && status.apiBase) {
        nextBase = setApiBase(status.apiBase);
      }

      if (status.state === 'running' || status.state === 'external') {
        setLocalBackendError(null);
        if (status.health && typeof status.health.auth_required === 'boolean') {
          applyHealthResult(status.health, nextBase);
        } else {
          try {
            const data = await checkHealth(nextBase);
            applyHealthResult(data, nextBase);
          } catch {
            // 已恢复运行，忽略补充探测异常
          }
        }
        setRestartingBackend(false);
        return;
      }

      if (status.state === 'error') {
        setLocalBackendError(formatFriendlyBackendError(status.error));
        setRestartingBackend(false);
        return;
      }

      if (status.state === 'starting') {
        let attempts = 0;
        restartPollTimerRef.current = window.setInterval(async () => {
          attempts += 1;
          try {
            const nextStatus = await window.electronAPI!.getBackendStatus();
            if (!mountedRef.current) {
              clearRestartPollTimer();
              return;
            }
            if (nextStatus.mode === 'local' && nextStatus.apiBase) {
              nextBase = setApiBase(nextStatus.apiBase);
            }
            if (nextStatus.state === 'running' || nextStatus.state === 'external') {
              clearRestartPollTimer();
              setLocalBackendError(null);
              setRestartingBackend(false);
              if (nextStatus.health && typeof nextStatus.health.auth_required === 'boolean') {
                applyHealthResult(nextStatus.health, nextBase);
              } else {
                try {
                  const data = await checkHealth(nextBase);
                  applyHealthResult(data, nextBase);
                } catch {
                  // ignore
                }
              }
              return;
            }
            if (nextStatus.state === 'error' || nextStatus.state !== 'starting' || attempts >= 25) {
              clearRestartPollTimer();
              setRestartingBackend(false);
              setLocalBackendError(
                formatFriendlyBackendError(
                  nextStatus.error || '本地服务重启超时，请检查端口占用或前往「服务连接」查看状态',
                ),
              );
            }
          } catch {
            if (attempts >= 25) {
              clearRestartPollTimer();
              if (mountedRef.current) {
                setRestartingBackend(false);
                setLocalBackendError('重启本地服务失败，请检查安装环境后重试');
              }
            }
          }
        }, 1000);
        return;
      }

      // 其他未知状态兜底探测一次
      try {
        const data = await checkHealth(nextBase);
        applyHealthResult(data, nextBase);
        setLocalBackendError(null);
      } catch (err: unknown) {
        setLocalBackendError(getApiErrorMessage(err, '本地服务暂未响应，请重试重启'));
      } finally {
        if (mountedRef.current) {
          setRestartingBackend(false);
        }
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setLocalBackendError(getApiErrorMessage(err, '重启本地服务失败，请稍后重试'));
        setRestartingBackend(false);
      }
    }
  }, [applyHealthResult, clearRestartPollTimer, restartingBackend]);

  return {
    authModeResolved,
    localBackendError,
    restartingBackend,
    handleRestartLocalBackend,
  };
}

/** 网页端鉴权模式确定前的占位：只在既没有登录态、又还不知道是否需要登录时短暂出现 */
function AuthPendingScreen() {
  return (
    <div className="bm-app-shell flex items-center justify-center gap-2.5 bg-background text-sm text-muted-foreground" role="status">
      <Spinner aria-hidden="true" className="size-4 text-primary" />
      <span>正在连接服务...</span>
    </div>
  );
}

function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);

  const hasToken = hydrated ? Boolean(token) : Boolean(getValidStoredToken());
  if (!authRequired || hasToken) {
    // 已登录或免登录时离开登录页：有被拦截前的原路由就回到原路由，否则去工作台
    return <Navigate to={resolvePostLoginPath(getLoginRedirectFrom(location.state))} replace />;
  }

  return <>{children}</>;
}

function WorkflowStepGuard({
  requiredStep,
  children,
}: {
  requiredStep: WorkflowStepNumber;
  children: React.ReactNode;
}) {
  const navigate = useNavigate();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const projectsLoaded = useAppStore((s) => s.projectsLoaded);
  const projectsLoading = useAppStore((s) => s.projectsLoading);
  const projectsError = useAppStore((s) => s.projectsError);
  const refreshProjects = useAppStore((s) => s.refreshProjects);

  // 首屏项目列表尚未拉取完成且已有本地选中项目时先等待，避免误将已完成前置步骤的项目重定向
  if (!projectsLoaded && currentProjectId) {
    if (projectsError && !projectsLoading) {
      return (
        <PageContainer>
          <Card className="py-0 md:py-0">
            <Empty size="lg">
              <EmptyHeader className="max-w-120">
                <EmptyTitle>项目列表加载失败，暂无法校验流程进度</EmptyTitle>
                <EmptyDescription className="text-destructive">{projectsError}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  variant="primary"
                  type="button"
                  onClick={() => void refreshProjects().catch(() => undefined)}
                >
                  重试加载
                </Button>
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => navigate('/dashboard')}
                >
                  返回工作台
                </Button>
              </EmptyContent>
            </Empty>
          </Card>
        </PageContainer>
      );
    }

    return (
      <PageContainer>
        <Card className="py-0 md:py-0">
          <Empty size="lg">
            <p className="text-sm text-muted-foreground">正在校验项目流程进度...</p>
          </Empty>
        </Card>
      </PageContainer>
    );
  }

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const workflowState = getProjectWorkflowState(currentProject);
  const targetStep = workflowState.getStep(requiredStep);

  if (!targetStep.unlocked) {
    return <Navigate to={workflowState.recommendedPath} replace />;
  }

  return <>{children}</>;
}

export default function App() {
  const navigate = useNavigate();
  const { authModeResolved, localBackendError, restartingBackend, handleRestartLocalBackend } =
    useBackendAuthSync();
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);
  const hasValidAuth = !authRequired || (hydrated ? Boolean(token) : Boolean(getValidStoredToken()));
  // 没有登录态且还不知道是否需要登录时先不渲染路由，等鉴权模式确定后再决定留在原路由还是去登录页
  const waitingAuthMode = !authModeResolved && !hasValidAuth;

  return (
    <TooltipProvider>
      {localBackendError && isElectronApp() && (
        // 盖在所有页面之上的常驻错误条（非模态，需要随时可点“重启”），故固定定位
        <Alert
          variant="danger"
          role="alert"
          className="fixed top-14 left-1/2 z-floating w-[min(760px,calc(100vw-2rem))] -translate-x-1/2 shadow-lg"
        >
          <AlertTriangle />
          <AlertTitle>本地内置服务异常，暂时无法加载或保存数据</AlertTitle>
          <AlertDescription className="text-xs">{localBackendError}</AlertDescription>
          <AlertAction>
            <Button
              variant="danger"
              size="sm"
              type="button"
              onClick={() => void handleRestartLocalBackend()}
              disabled={restartingBackend}
            >
              {restartingBackend ? <Spinner aria-hidden="true" /> : <RefreshCw />}
              <span>{restartingBackend ? '正在重启...' : '一键重启本地服务'}</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => navigate('/settings?tab=connection')}
            >
              <Server />
              <span>服务连接</span>
            </Button>
          </AlertAction>
        </Alert>
      )}

      {waitingAuthMode ? (
        <AuthPendingScreen />
      ) : (
        <Routes>
          <Route path="/login" element={<PublicOnlyRoute><LoginPage /></PublicOnlyRoute>} />
          <Route element={<AppLayout />}>
            <Route path="/" element={<Navigate to="/dashboard" replace />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route
              path="/interpret"
              element={
                <WorkflowStepGuard requiredStep={1}>
                  <InterpretPage />
                </WorkflowStepGuard>
              }
            />
            <Route
              path="/generate"
              element={
                <WorkflowStepGuard requiredStep={2}>
                  <GeneratePage />
                </WorkflowStepGuard>
              }
            />
            <Route
              path="/export"
              element={
                <WorkflowStepGuard requiredStep={3}>
                  <ExportPage />
                </WorkflowStepGuard>
              }
            />
            <Route path="/check" element={<CheckPage />} />
            <Route path="/format" element={<FormatPage />} />
            <Route path="/template-filler" element={<TemplateFillerPage />} />
            <Route path="/knowledge" element={<KnowledgePage />} />
            <Route path="/news" element={<NewsPage />} />
            <Route path="/admin" element={<AdminConsolePage />} />
            <Route path="/settings" element={<SettingsPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
        </Routes>
      )}
      <Toaster />
      <ConfirmDialogHost />
    </TooltipProvider>
  );
}
