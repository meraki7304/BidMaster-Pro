import { useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import AppLayout from './components/layout/AppLayout';
import DashboardPage from './pages/DashboardPage';
import InterpretPage from './pages/InterpretPage';
import GeneratePage from './pages/GeneratePage';
import ExportPage from './pages/ExportPage';
import CheckPage from './pages/CheckPage';
import FormatPage from './pages/FormatPage';
import KnowledgePage from './pages/KnowledgePage';
import NewsPage from './pages/NewsPage';
import SettingsPage from './pages/SettingsPage';
import LoginPage from './pages/LoginPage';
import { DEFAULT_LOCAL_USER, useAppStore } from './stores/appStore';
import {
  authApi,
  checkHealth,
  getApiBase,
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
      const resolvedDbType = data.db_type || (isLocalApiBase(targetBase) ? 'sqlite' : 'postgresql');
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
      } else if (!store.token && !localStorage.getItem('bidmaster_token') && store.user) {
        store.setUser(null);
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
            if (
              (status.state === 'running' || status.state === 'external') &&
              status.health &&
              typeof status.health.auth_required === 'boolean'
            ) {
              applyHealthResult(status.health, targetBase);
              return;
            }

            if (status.state === 'starting') {
              let attempts = 0;
              intervalId = window.setInterval(async () => {
                attempts += 1;
                try {
                  const nextStatus = await window.electronAPI!.getBackendStatus();
                  if (cancelled) {
                    clearTimers();
                    return;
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

      const tryCheckHealth = async (retriesLeft: number): Promise<void> => {
        if (cancelled) return;
        try {
          const data = await checkHealth(targetBase);
          applyHealthResult(data, targetBase);
        } catch {
          if (cancelled) return;
          if (retriesLeft > 0 && isLocalApiBase(targetBase)) {
            timeoutId = window.setTimeout(() => {
              void tryCheckHealth(retriesLeft - 1);
            }, 1500);
          } else if (!isLocalApiBase(targetBase)) {
            useAppStore.getState().setAuthRequired(true);
          }
        }
      };

      await tryCheckHealth(isLocalApiBase(targetBase) ? 4 : 0);
    };

    void probe();

    return () => {
      cancelled = true;
      clearTimers();
    };
  }, [apiBase]);
}

function PublicOnlyRoute({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);

  const isSwitchMode = new URLSearchParams(location.search).get('switch') === '1';
  if (isSwitchMode) {
    return <>{children}</>;
  }

  const hasToken = hydrated ? Boolean(token) : Boolean(localStorage.getItem('bidmaster_token'));
  if (!authRequired || hasToken) {
    return <Navigate to="/dashboard" replace />;
  }

  return <>{children}</>;
}

export default function App() {
  useBackendAuthSync();

  return (
    <Routes>
      <Route path="/login" element={<PublicOnlyRoute><LoginPage /></PublicOnlyRoute>} />
      <Route element={<AppLayout />}>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/interpret" element={<InterpretPage />} />
        <Route path="/generate" element={<GeneratePage />} />
        <Route path="/export" element={<ExportPage />} />
        <Route path="/check" element={<CheckPage />} />
        <Route path="/format" element={<FormatPage />} />
        <Route path="/knowledge" element={<KnowledgePage />} />
        <Route path="/news" element={<NewsPage />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
    </Routes>
  );
}
