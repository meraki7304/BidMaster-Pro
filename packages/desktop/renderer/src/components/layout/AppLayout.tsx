import { useEffect, useRef, useState } from 'react';
import { Outlet, Navigate, useNavigate } from 'react-router-dom';
import { AlertTriangle, Settings, X } from 'lucide-react';
import Sidebar from './Sidebar';
import Header from './Header';
import FloatingAssistant from '../company/FloatingAssistant';
import { useAppStore } from '../../stores/appStore';
import { useTaskStore } from '../../stores/taskStore';
import { useResponsive } from '../../hooks/useResponsive';
import { hasPermission } from '../../utils/permissions';
import { getValidStoredToken, subscribeAgentDisabled, type AgentDisabledNotice } from '../../services/api';

export default function AppLayout() {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const token = useAppStore((s) => s.token);
  const user = useAppStore((s) => s.user);
  const hydrated = useAppStore((s) => s._hydrated);
  const authRequired = useAppStore((s) => s.authRequired);
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const canManageAgents = hasPermission(user, 'settings.agent', authRequired);
  const activeTasks = useTaskStore((s) => s.activeTasks);
  const syncTasks = useTaskStore((s) => s.syncTasks);
  const [disabledNotice, setDisabledNotice] = useState<AgentDisabledNotice | null>(null);
  const prevActiveProjectTasksRef = useRef<Map<string, string>>(new Map());

  const hasValidAuth = !authRequired || (hydrated ? Boolean(token) : Boolean(getValidStoredToken()));
  const hasActiveTasks = activeTasks.length > 0;

  useEffect(() => {
    return subscribeAgentDisabled((notice) => {
      setDisabledNotice(notice);
    });
  }, []);

  useEffect(() => {
    return () => {
      const state = useAppStore.getState();
      const stillAuthed =
        !state.authRequired || Boolean(state.token) || Boolean(getValidStoredToken());
      if (!stillAuthed) {
        useTaskStore.getState().reset();
      }
    };
  }, []);

  useEffect(() => {
    if (!hasValidAuth) {
      useTaskStore.getState().reset();
      return;
    }
    if (currentProjectId) {
      void Promise.all([
        syncTasks(currentProjectId),
        syncTasks(undefined, { preserveProjectId: currentProjectId }),
      ]);
    } else {
      void syncTasks();
    }
  }, [hasValidAuth, currentProjectId, syncTasks]);

  useEffect(() => {
    if (!hasValidAuth || !hasActiveTasks) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      const syncPromise = currentProjectId
        ? Promise.all([
            syncTasks(currentProjectId),
            syncTasks(undefined, { preserveProjectId: currentProjectId }),
          ])
        : syncTasks();
      void syncPromise.finally(() => {
        inFlight = false;
      });
    }, 3000);
    return () => {
      window.clearInterval(timer);
    };
  }, [hasValidAuth, hasActiveTasks, currentProjectId, syncTasks]);

  useEffect(() => {
    if (!hasValidAuth) {
      prevActiveProjectTasksRef.current = new Map();
      return;
    }
    const nextProjectTasks = new Map<string, string>();
    for (const task of activeTasks) {
      if (task.task_id && task.project_id) {
        nextProjectTasks.set(task.task_id, String(task.project_id));
      }
    }
    let finishedProjectTask = false;
    for (const prevTaskId of prevActiveProjectTasksRef.current.keys()) {
      if (!nextProjectTasks.has(prevTaskId)) {
        finishedProjectTask = true;
        break;
      }
    }
    prevActiveProjectTasksRef.current = nextProjectTasks;
    if (finishedProjectTask) {
      void useAppStore.getState().refreshProjects().catch(() => undefined);
    }
  }, [hasValidAuth, activeTasks]);

  if (authRequired && !hasValidAuth) {
    return <Navigate to="/login" replace />;
  }

  return (
    <div
      className="bm-app-shell"
      style={{ display: 'flex', overflow: 'hidden', background: 'var(--color-bg)' }}
    >
      <Sidebar />
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: 'var(--color-bg)',
        }}
      >
        <Header />
        <main
          style={{
            flex: 1,
            overflow: 'auto',
            WebkitOverflowScrolling: 'touch',
            padding: isMobile
              ? '14px 12px calc(56px + env(safe-area-inset-bottom, 0px))'
              : '20px 28px 64px',
            background: 'var(--color-bg)',
          }}
        >
          <div style={{ maxWidth: 'var(--content-max-width, 1480px)', margin: '0 auto', width: '100%' }}>
            {disabledNotice && (
              <div
                className="bm-callout bm-callout-warning"
                style={{
                  marginBottom: '16px',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 320px' }}>
                  <AlertTriangle size={16} style={{ flexShrink: 0 }} />
                  <span>
                    {disabledNotice.detail}
                    {/* 后端提示已包含去哪里启用时不再重复补充 */}
                    {disabledNotice.detail.includes('平台设置')
                      ? ''
                      : `${disabledNotice.detail.endsWith('。') ? '' : '。'}${
                          canManageAgents
                            ? '请前往「平台设置 → 智能体」重新启用后再试。'
                            : '请联系管理员在「平台设置 → 智能体」中重新启用后再试。'
                        }`}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                  {canManageAgents && (
                    <button
                      type="button"
                      onClick={() => {
                        setDisabledNotice(null);
                        navigate('/settings?tab=agents');
                      }}
                      className="bm-btn bm-btn-primary bm-btn-sm"
                    >
                      <Settings size={13} />
                      <span>前往设置</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDisabledNotice(null)}
                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    title="关闭提示"
                    aria-label="关闭提示"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}
            <Outlet />
          </div>
        </main>
      </div>
      <FloatingAssistant />
    </div>
  );
}
