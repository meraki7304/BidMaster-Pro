import { useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import AppLayout from './components/layout/AppLayout';
import { TooltipProvider } from '@/components/ui/tooltip';
import DashboardPage from './pages/DashboardPage';
import InterpretPage from './pages/InterpretPage';
import GeneratePage from './pages/GeneratePage';
import ExportPage from './pages/ExportPage';
import CheckPage from './pages/CheckPage';
import FormatPage from './pages/FormatPage';
import KnowledgePage from './pages/KnowledgePage';
import NewsPage from './pages/NewsPage';
import SettingsPage from './pages/SettingsPage';
import AdminConsolePage from './pages/AdminConsolePage';
import LoginPage from './pages/LoginPage';
import { DEFAULT_LOCAL_USER, useAppStore } from './stores/appStore';
import { getProjectWorkflowState, type WorkflowStepNumber } from './utils/workflow';
import {
  authApi,
  checkHealth,
  getApiBase,
  getValidStoredToken,
  isElectronApp,
  isLocalApiBase,
  setApiBase,
  subscribeApiBase,
  type HealthCheckResponse,
} from './services/api';

function useBackendAuthSync() {
  const [apiBase, setCurrentApiBase] = useState<string>(() => getApiBase());
  const configSyncedRef = useRef(false);

  useEffect(() => {
    return subscribeApiBase((nextBase) => {
      setCurrentApiBase(nextBase);
    });
  }, []);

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

    const applyHealthResult = (data: HealthCheckResponse, targetBase: string) => {
      if (cancelled) return;
      const isLocalTarget = isLocalApiBase(targetBase);
      const resolvedDbType = data.db_type || (isLocalTarget ? 'sqlite' : 'postgresql');
      const required =
        typeof data.auth_required === 'boolean'
          ? data.auth_required
          : resolvedDbType.toLowerCase() !== 'sqlite';

      const store = useAppStore.getState();
      store.setAuthRequired(required);
      store.setDbType(resolvedDbType);

      if (!required) {
        if (!store.user) {
          store.setUser(DEFAULT_LOCAL_USER);
        }
        authApi
          .me()
          .then((res) => {
            if (cancelled) return;
            const latest = useAppStore.getState();
            if (!latest.authRequired && res.data?.id) {
              latest.setUser(res.data);
            }
          })
          .catch(() => {
            if (cancelled) return;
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
            if (cancelled) return;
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
            if (
              (status.state === 'running' || status.state === 'external') &&
              status.health &&
              typeof status.health.auth_required === 'boolean'
            ) {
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
                  if (nextStatus.state !== 'starting' || attempts >= 25) {
                    clearTimers();
                    if (nextStatus.state !== 'error') {
                      try {
                        const data = await checkHealth(targetBase);
                        applyHealthResult(data, targetBase);
                      } catch {
                        // 保持当前默认状态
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
          } else if (isExplicitRemoteDesktop) {
            useAppStore.getState().setAuthRequired(true);
          }
        }
      };

      await tryCheckHealth(isLocalTarget ? 4 : 0);
    };

    void probe();

    return () => {
      cancelled = true;
      clearTimers();
    };
  }, [apiBase]);
}

function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);

  const hasToken = hydrated ? Boolean(token) : Boolean(getValidStoredToken());
  if (!authRequired || hasToken) {
    return <Navigate to="/dashboard" replace />;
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
        <div className="bm-page">
          <div className="bm-card bm-empty" style={{ padding: '48px 20px' }}>
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              项目列表加载失败，暂无法校验流程进度
            </div>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-danger)',
                margin: '0 0 18px',
                maxWidth: '480px',
                lineHeight: 1.6,
              }}
            >
              {projectsError}
            </p>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => void refreshProjects().catch(() => undefined)}
                className="bm-btn bm-btn-primary"
              >
                重试加载
              </button>
              <button
                type="button"
                onClick={() => navigate('/dashboard')}
                className="bm-btn bm-btn-secondary"
              >
                返回工作台
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="bm-page">
        <div className="bm-card bm-empty" style={{ padding: '48px 20px' }}>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0 }}>
            正在校验项目流程进度...
          </p>
        </div>
      </div>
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
  useBackendAuthSync();

  return (
    <TooltipProvider delayDuration={150} skipDelayDuration={250}>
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
          <Route path="/knowledge" element={<KnowledgePage />} />
          <Route path="/news" element={<NewsPage />} />
          <Route path="/admin" element={<AdminConsolePage />} />
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </TooltipProvider>
  );
}
