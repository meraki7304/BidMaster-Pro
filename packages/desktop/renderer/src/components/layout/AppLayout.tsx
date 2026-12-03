import { useEffect, useRef, useState } from 'react';
import { Outlet, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, Settings } from 'lucide-react';
import Sidebar from './Sidebar';
import Header from './Header';
import FloatingAssistant from '../company/FloatingAssistant';
import { useAppStore } from '../../stores/appStore';
import { useTaskStore } from '../../stores/taskStore';
import { hasPermission } from '../../utils/permissions';
import { getValidStoredToken, subscribeAgentDisabled, type AgentDisabledNotice } from '../../services/api';
import type { LoginRedirectState } from '../../utils/loginRedirect';
import { Alert, AlertAction, AlertClose, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export default function AppLayout() {
  const navigate = useNavigate();
  const location = useLocation();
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
  // 用户从菜单主动退出：跳登录页时不记录当前地址，重新登录后回工作台
  const userLoggedOutRef = useRef(false);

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
    // 未登录或登录态失效：带上原本要去的地址（含查询参数），登录成功后回到这里
    const redirectState: LoginRedirectState | undefined = userLoggedOutRef.current
      ? undefined
      : { from: `${location.pathname}${location.search}${location.hash}` };
    return <Navigate to="/login" replace state={redirectState} />;
  }

  return (
    <div className="bm-app-shell flex overflow-hidden bg-background">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        <Header
          onLogout={() => {
            userLoggedOutRef.current = true;
          }}
        />
        <main className="flex-1 overflow-auto bg-background px-3 pt-3.5 pb-[calc(3.5rem+env(safe-area-inset-bottom,0px))] md:px-8 md:pt-5 md:pb-16">
          <div className="mx-auto w-full max-w-(--content-max-width)">
            {disabledNotice && (
              <Alert variant="warning" className="mb-4">
                <AlertTriangle />
                <AlertDescription>
                  {disabledNotice.detail}
                  {/* 后端提示已包含去哪里启用时不再重复补充 */}
                  {disabledNotice.detail.includes('平台设置')
                    ? ''
                    : `${disabledNotice.detail.endsWith('。') ? '' : '。'}${
                        canManageAgents
                          ? '请前往「平台设置 → 智能体」重新启用后再试。'
                          : '请联系管理员在「平台设置 → 智能体」中重新启用后再试。'
                      }`}
                </AlertDescription>
                {canManageAgents && (
                  <AlertAction>
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setDisabledNotice(null);
                        navigate('/settings?tab=agents');
                      }}
                    >
                      <Settings />
                      <span>前往设置</span>
                    </Button>
                  </AlertAction>
                )}
                <AlertClose onClick={() => setDisabledNotice(null)} tooltip="关闭提示" />
              </Alert>
            )}
            <Outlet />
          </div>
        </main>
      </div>
      <FloatingAssistant />
    </div>
  );
}
