import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  User,
  ChevronRight,
  ChevronDown,
  LayoutDashboard,
  X,
  LogOut,
  Laptop,
  Server,
  Settings,
  FolderOpen,
  Plus,
  Check,
  RefreshCw,
  Loader2,
  Menu,
} from 'lucide-react';
import { canReadAllProjects, useAppStore, type ProjectScope } from '../../stores/appStore';
import { useTaskStore } from '../../stores/taskStore';
import { useResponsive } from '../../hooks/useResponsive';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../../utils/workflow';
import { hasPermission } from '../../utils/permissions';
import {
  authApi,
  formatDbType,
  getApiBase,
  getApiErrorMessage,
  getValidStoredToken,
  isElectronApp,
  projectApi,
  shouldShowCustomWindowControls,
  subscribeApiBase,
  type BackgroundTaskResponse,
} from '../../services/api';
import WindowControls from './WindowControls';

const TASK_TYPE_ROUTE_MAP: Record<string, string> = {
  tender_parse: '/interpret',
  tender_interpret: '/interpret',
  interpret_key_points: '/interpret',
  interpret_scoring_matrix: '/interpret',
  interpret_risk_alert: '/interpret',
  mandatory_extract: '/interpret',

  outline_gen: '/generate',
  structure_gen: '/generate',
  multi_agent_pipeline: '/generate',
  agent_pipeline: '/generate',
  agent_pipeline_resume: '/generate',
  batch_chapter_gen: '/generate',
  chapter_gen: '/generate',
  chapter_expand: '/generate',
  chapter_image_gen: '/generate',

  full_check: '/check?mode=project',
  upload_full_check: '/check?mode=project',
  single_check: '/check?mode=project',
  upload_single_check: '/check?mode=project',
  selfcheck_rerun: '/check?mode=project',

  project_format_check: '/export',
  project_export: '/export',

  news_crawl: '/news',
  news_ai_pick: '/news',
  news_task_run: '/news',
  news_semantic_filter: '/news',
  news_refresh_hot: '/news',
  news_to_project: '/news',
};

const TASK_TYPE_STAGE_FALLBACK: Record<string, string> = {
  tender_parse: '招标文件解析中',
  tender_interpret: '全量AI解读中',
  interpret_key_points: '核心要点提炼中',
  interpret_scoring_matrix: '评分细则提取中',
  interpret_risk_alert: '深度风险扫描中',
  mandatory_extract: '废标红线核查中',
  outline_gen: '标书目录生成中',
  structure_gen: '套用章节模板中',
  multi_agent_pipeline: '全流程自动生成中',
  agent_pipeline: '全流程自动生成中',
  agent_pipeline_resume: '继续自动生成中',
  batch_chapter_gen: '批量撰写章节中',
  chapter_gen: '章节撰写中',
  chapter_expand: '章节扩写润色中',
  chapter_image_gen: '章节AI配图生成中',
  full_check: '全面合规审查中',
  upload_full_check: '标书全面审查中',
  single_check: '单项合规审查中',
  upload_single_check: '单项审查中',
  selfcheck_rerun: '废标自查补跑中',
  project_format_check: '版式合规预检中',
  project_export: '标书导出中',
  news_crawl: '商机资讯采集中',
  news_ai_pick: 'AI筛选商机中',
  news_task_run: '监控任务采集中',
  news_semantic_filter: 'AI筛选高匹配商机中',
  news_refresh_hot: '刷新今日热点商机中',
  news_to_project: '商机一键立项中',
};

function formatTaskPercent(progress?: number): number {
  if (typeof progress !== 'number' || !Number.isFinite(progress) || progress <= 0) return 0;
  const pct = progress <= 1 ? Math.round(progress * 100) : Math.round(progress);
  return Math.max(0, Math.min(100, pct));
}

function getTaskStageText(task: BackgroundTaskResponse): string {
  const msg = (task.progress_message || '').trim();
  if (msg) return msg;
  return (task.task_type && TASK_TYPE_STAGE_FALLBACK[task.task_type]) || '后台任务执行中';
}

function pickPrimaryTask(tasks: BackgroundTaskResponse[]): BackgroundTaskResponse | null {
  if (tasks.length === 0) return null;
  return tasks.reduce((best, item) => {
    const bestRunning = best.status === 'running' ? 1 : 0;
    const itemRunning = item.status === 'running' ? 1 : 0;
    if (itemRunning !== bestRunning) return itemRunning > bestRunning ? item : best;
    const bestPct = formatTaskPercent(best.progress);
    const itemPct = formatTaskPercent(item.progress);
    if (itemPct !== bestPct) return itemPct > bestPct ? item : best;
    return (item.created_at ?? 0) >= (best.created_at ?? 0) ? item : best;
  });
}

const pipelineMeta: Record<string, { label: string; step: number; color: string }> = {
  '/interpret': { label: '招标解读', step: 1, color: '#2563eb' },
  '/generate': { label: '投标生成', step: 2, color: '#059669' },
  '/export': { label: '标书导出', step: 3, color: '#0f766e' },
};

const otherPageMeta: Record<string, { label: string; color: string }> = {
  '/check': { label: '标书合规审查', color: '#d97706' },
  '/format': { label: 'Word 排版', color: '#475569' },
  '/knowledge': { label: '企业资料与知识库', color: '#059669' },
  '/news': { label: '资讯中心', color: '#2563eb' },
  '/admin': { label: '管理中心', color: '#2563eb' },
  '/settings': { label: '平台设置', color: '#475569' },
};

export default function Header() {
  const location = useLocation();
  const navigate = useNavigate();
  const {
    currentProjectId,
    projectScope,
    projects,
    projectsLoaded,
    projectsLoading,
    projectsError,
    setCurrentProject,
    upsertProject,
    refreshProjects,
    user,
    token,
    logout,
    authRequired,
    dbType,
    toggleMobileSidebar,
  } = useAppStore();
  const canSwitchScope = canReadAllProjects(user, authRequired);
  const canCreateProject = hasPermission(user, 'project.create', authRequired);
  const { isMobile } = useResponsive();

  const currentPath = location.pathname;
  const searchParams = new URLSearchParams(location.search);
  const meta = pipelineMeta[currentPath];
  const subMeta = otherPageMeta[currentPath];

  const isCheckProjectMode = currentPath === '/check' && searchParams.get('mode') === 'project';
  const isProjectRequiredPage = Boolean(meta) || isCheckProjectMode;
  const showProjectSelector = currentPath === '/dashboard' || isProjectRequiredPage;

  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showQuickCreate, setShowQuickCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState('');

  const [showUserMenu, setShowUserMenu] = useState(false);
  const [apiBaseKey, setApiBaseKey] = useState<string>(() => getApiBase());

  const isElectron = isElectronApp();
  const showWindowControls = shouldShowCustomWindowControls();
  const headerRef = useRef<HTMLElement>(null);
  const lastRefreshContextKeyRef = useRef<string>('');
  const dbLabel = formatDbType(dbType);

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const currentStatus = currentProject ? getProjectDisplayStatus(currentProject) : null;
  const getProjectOwnerTag = (proj: { user_id?: string | null; owner_name?: string; owner_email?: string }) => {
    if (!authRequired) return null;
    const isOther = Boolean(proj.user_id && user?.id && proj.user_id !== user.id);
    if (!isOther && projectScope !== 'all') return null;
    const rawName = (proj.owner_name || proj.owner_email || '').trim();
    if (!isOther) {
      return { label: rawName ? `${rawName}（我）` : '我', isOther: false };
    }
    return { label: rawName || '其他成员', isOther: true };
  };
  const currentProjectOwnerTag = currentProject ? getProjectOwnerTag(currentProject) : null;
  const activeTasks = useTaskStore((s) => s.activeTasks);
  const hasAnyActiveTask = useMemo(
    () => activeTasks.some((t) => t.status === 'pending' || t.status === 'running'),
    [activeTasks],
  );

  const { activeTasksByProject, otherProjectActiveTasks, otherRunningProjectIds } = useMemo(() => {
    const byProject = new Map<string, BackgroundTaskResponse[]>();
    const otherTasks: BackgroundTaskResponse[] = [];
    const otherIds = new Set<string>();
    const activePid = currentProjectId ? String(currentProjectId) : '';

    for (const task of activeTasks) {
      if (task.status !== 'pending' && task.status !== 'running') continue;
      const pid = task.project_id ? String(task.project_id) : '';
      if (!pid) continue;
      const bucket = byProject.get(pid);
      if (bucket) {
        bucket.push(task);
      } else {
        byProject.set(pid, [task]);
      }
      if (pid !== activePid) {
        otherTasks.push(task);
        otherIds.add(pid);
      }
    }

    return {
      activeTasksByProject: byProject,
      otherProjectActiveTasks: otherTasks,
      otherRunningProjectIds: Array.from(otherIds),
    };
  }, [activeTasks, currentProjectId]);

  const handleClickOtherRunningCapsule = () => {
    setShowUserMenu(false);
    if (otherRunningProjectIds.length === 1) {
      const targetPid = otherRunningProjectIds[0];
      const targetTasks = activeTasksByProject.get(targetPid) || [];
      const primaryTask = pickPrimaryTask(targetTasks);
      const targetRoute =
        (primaryTask?.task_type && TASK_TYPE_ROUTE_MAP[primaryTask.task_type]) || '/dashboard';
      setCurrentProject(targetPid);
      setShowProjectMenu(false);
      navigate(targetRoute);
      return;
    }
    if (showProjectSelector) {
      setShowProjectMenu(true);
      void refreshProjects().catch(() => undefined);
    } else {
      navigate('/dashboard');
    }
  };

  const otherRunningTooltip = useMemo(() => {
    if (otherProjectActiveTasks.length === 0) return '';
    const summaries = otherRunningProjectIds.slice(0, 3).map((pid) => {
      const projName = projects.find((p) => p.id === pid)?.name || `项目 ${pid.slice(0, 8)}`;
      const primary = pickPrimaryTask(activeTasksByProject.get(pid) || []);
      if (!primary) return projName;
      const pct = formatTaskPercent(primary.progress);
      return `${projName}（${getTaskStageText(primary)}${pct > 0 ? ` ${pct}%` : ''}）`;
    });
    const extra = otherRunningProjectIds.length > 3 ? ` 等 ${otherRunningProjectIds.length} 个项目` : '';
    const actionHint = otherRunningProjectIds.length === 1 ? '点击快速切回查看进度' : '点击展开项目列表切换';
    return `其他项目后台运行中：${summaries.join('；')}${extra} — ${actionHint}`;
  }, [otherProjectActiveTasks.length, otherRunningProjectIds, projects, activeTasksByProject]);

  useEffect(() => {
    return subscribeApiBase((nextBase) => {
      setApiBaseKey(nextBase);
    });
  }, []);

  // 合并初始化/身份变化刷新与缺失项目补拉，消除首屏双发并发请求并守卫鉴权就绪态
  useEffect(() => {
    const hasValidToken = Boolean(token || getValidStoredToken());
    if (authRequired && !hasValidToken) {
      lastRefreshContextKeyRef.current = '';
      return;
    }

    const contextKey = `${apiBaseKey}|${authRequired ? 'auth' : 'local'}|${token || ''}|${user?.id || ''}`;
    if (lastRefreshContextKeyRef.current !== contextKey) {
      lastRefreshContextKeyRef.current = contextKey;
      void refreshProjects().catch(() => undefined);
      return;
    }

    if (!currentProjectId) return;
    if (!projectsLoaded || projectsLoading || projectsError || useAppStore.getState().projectsLoading) return;
    if (projects.some((p) => p.id === currentProjectId)) return;
    void refreshProjects().catch(() => undefined);
  }, [
    apiBaseKey,
    authRequired,
    token,
    user?.id,
    currentProjectId,
    projects,
    projectsLoaded,
    projectsLoading,
    projectsError,
    refreshProjects,
  ]);

  // 点击外部或按 Esc 自动收起弹出菜单
  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(e.target as Node)) {
        setShowProjectMenu(false);
        setShowUserMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowProjectMenu(false);
        setShowUserMenu(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const handleToggleProjectMenu = () => {
    const nextOpen = !showProjectMenu;
    setShowProjectMenu(nextOpen);
    setShowUserMenu(false);
    setCreateError('');
    if (nextOpen) {
      refreshProjects()
        .then((list) => {
          if (list.length === 0) {
            setShowQuickCreate(true);
          }
        })
        .catch(() => undefined);
    }
  };

  const handleManualRefreshProjects = async () => {
    try {
      await refreshProjects();
    } catch {
      // ignore
    }
  };

  const handleSwitchHeaderScope = (nextScope: ProjectScope) => {
    if (!canSwitchScope) return;
    if (nextScope === projectScope && projectsLoaded) return;
    void refreshProjects(nextScope).catch(() => undefined);
  };

  const handleQuickCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!canCreateProject || !trimmed || creatingProject) return;
    setCreatingProject(true);
    setCreateError('');
    try {
      const res = await projectApi.create(trimmed);
      const newId: string | undefined = res.data?.project_id || res.data?.id;
      if (newId) {
        upsertProject({
          id: newId,
          name: res.data?.name || trimmed,
          status: res.data?.status || 'created',
          created_at: res.data?.created_at || new Date().toISOString(),
          user_id: res.data?.user_id ?? user?.id ?? null,
          owner_name: res.data?.owner_name || user?.name,
          owner_email: res.data?.owner_email || user?.email,
          workflow: res.data?.workflow,
        });
        setCurrentProject(newId);
        // 新项目尚未完成招标解读，若当前停留在后续步骤则直接回到第 1 步
        if (currentPath === '/generate' || currentPath === '/export') {
          navigate('/interpret');
        }
      }
      setNewProjectName('');
      setShowQuickCreate(false);
      setShowProjectMenu(false);
      void refreshProjects().catch(() => undefined);
    } catch (e) {
      setCreateError(getApiErrorMessage(e, '创建项目失败'));
    } finally {
      setCreatingProject(false);
    }
  };

  const handleLogout = () => {
    // 同时通知后端销毁 session（fire-and-forget，失败不阻塞本地登出）
    authApi.logout().catch(() => undefined);
    logout();
    setShowUserMenu(false);
    navigate('/login');
  };

  const needsProjectAttention = isProjectRequiredPage && !currentProjectId;

  return (
    <header
      ref={headerRef}
      className={isElectron ? 'bm-titlebar-drag' : undefined}
      style={{
        height: 'var(--header-height)',
        minHeight: 'var(--header-height)',
        background: 'var(--color-surface)',
        borderBottom: '1px solid var(--color-border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: isMobile ? '0 12px' : showWindowControls ? '0 0 0 24px' : '0 24px',
        position: 'relative',
        gap: isMobile ? '8px' : '16px',
        flexShrink: 0,
      }}
    >
      {/* Left: Mobile Hamburger + Clean Breadcrumb + Project Context Capsule */}
      <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '8px' : '16px', minWidth: 0, flex: 1 }}>
        {isMobile && (
          <button
            type="button"
            onClick={() => {
              setShowProjectMenu(false);
              setShowUserMenu(false);
              toggleMobileSidebar();
            }}
            aria-label="打开导航菜单"
            title="打开导航菜单"
            className="bm-btn bm-btn-ghost bm-btn-icon"
            style={{
              width: '36px',
              height: '36px',
              position: 'relative',
              flexShrink: 0,
              marginLeft: '-4px',
              color: 'var(--color-text)',
            }}
          >
            <Menu size={19} />
            {hasAnyActiveTask && (
              <span
                className="animate-pulse"
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  top: '7px',
                  right: '7px',
                  width: '7px',
                  height: '7px',
                  borderRadius: '50%',
                  background: 'var(--color-primary)',
                  border: '1.5px solid var(--color-surface)',
                }}
              />
            )}
          </button>
        )}

        <nav
          aria-label="页面位置"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            fontSize: '13px',
            flexShrink: 0,
            minWidth: 0,
          }}
        >
          {(!isMobile || (!meta && !subMeta)) && (
            <button
              type="button"
              onClick={() => navigate('/dashboard')}
              className="bm-btn bm-btn-ghost bm-btn-sm"
              style={{
                height: '28px',
                padding: isMobile ? '0 6px' : '0 8px',
                fontSize: '13px',
                fontWeight: !meta && !subMeta ? 600 : 500,
                color: !meta && !subMeta ? 'var(--color-text)' : 'var(--color-text-secondary)',
              }}
            >
              <LayoutDashboard size={14} />
              <span>工作台</span>
            </button>
          )}

          {meta && (
            <>
              {!isMobile && <ChevronRight size={13} color="var(--color-border-strong)" />}
              <span
                style={{
                  color: 'var(--color-text)',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  whiteSpace: 'nowrap',
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: '18px',
                    height: '18px',
                    borderRadius: '50%',
                    background: `${meta.color}18`,
                    color: meta.color,
                    fontSize: '11px',
                    fontWeight: 700,
                    flexShrink: 0,
                  }}
                >
                  {meta.step}
                </span>
                {meta.label}
              </span>
            </>
          )}

          {subMeta && (
            <>
              {!isMobile && <ChevronRight size={13} color="var(--color-border-strong)" />}
              <span
                style={{
                  color: 'var(--color-text)',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  maxWidth: isMobile ? '168px' : undefined,
                }}
              >
                {subMeta.label}
              </span>
            </>
          )}
        </nav>

        {showProjectSelector && (
          <>
            {!isMobile && (
              <span
                aria-hidden="true"
                style={{
                  width: '1px',
                  height: '18px',
                  background: 'var(--color-border)',
                  flexShrink: 0,
                }}
              />
            )}

            <div style={{ position: 'relative', minWidth: 0 }}>
              <button
                type="button"
                onClick={handleToggleProjectMenu}
                title={
                  currentProject
                    ? `当前项目：${currentProject.name}${currentProjectOwnerTag ? `（负责人：${currentProjectOwnerTag.label}）` : ''}（点击切换或新建）`
                    : '点击选择或新建投标项目'
                }
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: isMobile ? '6px' : '8px',
                  height: '32px',
                  padding: isMobile ? '0 9px' : '0 12px',
                  borderRadius: 'var(--radius-pill)',
                  fontSize: '12.5px',
                  cursor: 'pointer',
                  maxWidth: isMobile ? 'min(180px, 44vw)' : currentProjectOwnerTag ? '460px' : '380px',
                  background: needsProjectAttention
                    ? 'var(--color-warning-light)'
                    : showProjectMenu
                      ? 'var(--color-primary-light)'
                      : currentProject
                        ? 'var(--color-surface)'
                        : 'var(--color-surface-subtle)',
                  border: needsProjectAttention
                    ? '1px solid #fcd34d'
                    : showProjectMenu
                      ? '1px solid var(--color-primary-border)'
                      : currentProject
                        ? '1px solid var(--color-border-strong)'
                        : '1px solid var(--color-border)',
                  boxShadow: currentProject && !showProjectMenu ? 'var(--shadow-xs)' : 'none',
                  color: needsProjectAttention ? '#92400e' : 'var(--color-text)',
                  transition: 'all var(--transition-fast)',
                }}
              >
                <FolderOpen
                  size={14}
                  color={
                    needsProjectAttention
                      ? 'var(--color-warning)'
                      : currentProject
                        ? 'var(--color-primary)'
                        : 'var(--color-text-secondary)'
                  }
                  style={{ flexShrink: 0 }}
                />

                {currentProject ? (
                  <>
                    <span
                      style={{
                        fontWeight: 600,
                        color: 'var(--color-text)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: isMobile ? 'min(120px, 30vw)' : '200px',
                      }}
                    >
                      {currentProject.name}
                    </span>
                    {!isMobile && currentProjectOwnerTag && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                          padding: '1px 7px',
                          borderRadius: '999px',
                          fontSize: '11px',
                          fontWeight: 500,
                          background: currentProjectOwnerTag.isOther ? '#eff6ff' : 'var(--color-surface-muted)',
                          color: currentProjectOwnerTag.isOther ? '#1d4ed8' : 'var(--color-text-secondary)',
                          border: currentProjectOwnerTag.isOther
                            ? '1px solid #bfdbfe'
                            : '1px solid var(--color-border)',
                          maxWidth: '104px',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        <User size={10} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {currentProjectOwnerTag.label}
                        </span>
                      </span>
                    )}
                    {!isMobile && currentStatus && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          paddingLeft: '8px',
                          borderLeft: '1px solid var(--color-border)',
                          fontSize: '12px',
                          color: 'var(--color-text-secondary)',
                          fontWeight: 500,
                          flexShrink: 0,
                        }}
                      >
                        <span
                          style={{
                            width: '6px',
                            height: '6px',
                            borderRadius: '50%',
                            background: currentStatus.dotColor,
                            flexShrink: 0,
                          }}
                        />
                        {currentStatus.label}
                      </span>
                    )}
                  </>
                ) : (
                  <span
                    style={{
                      fontWeight: 500,
                      color: needsProjectAttention ? '#92400e' : 'var(--color-text-secondary)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {projects.length === 0 ? '新建项目' : isMobile ? '选择项目' : '选择当前投标项目'}
                  </span>
                )}

                <ChevronDown
                  size={13}
                  color={needsProjectAttention ? 'var(--color-warning)' : 'var(--color-text-muted)'}
                  style={{
                    flexShrink: 0,
                    transform: showProjectMenu ? 'rotate(180deg)' : 'rotate(0)',
                    transition: 'transform var(--transition-fast)',
                  }}
                />
              </button>

              {showProjectMenu && (
                <div
                  className="bm-popover"
                  style={
                    isMobile
                      ? {
                          position: 'fixed',
                          top: 'calc(var(--header-height) + 6px)',
                          left: '12px',
                          right: '12px',
                          width: 'auto',
                          maxWidth: 'calc(100vw - 24px)',
                          zIndex: 120,
                        }
                      : {
                          position: 'absolute',
                          top: 'calc(100% + 8px)',
                          left: 0,
                          width: 'min(396px, calc(100vw - 24px))',
                          zIndex: 120,
                        }
                  }
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 14px',
                      borderBottom: '1px solid var(--color-border)',
                      background: 'var(--color-surface-subtle)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                        切换投标项目
                      </span>
                      <span className="bm-tab-count">{projects.length}</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <button
                        type="button"
                        onClick={handleManualRefreshProjects}
                        disabled={projectsLoading}
                        title="刷新项目列表"
                        className="bm-btn bm-btn-secondary bm-btn-sm bm-btn-icon"
                      >
                        <RefreshCw
                          size={13}
                          style={projectsLoading ? { animation: 'spin 1s linear infinite' } : undefined}
                        />
                      </button>
                      {canCreateProject && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowQuickCreate((v) => !v);
                            setCreateError('');
                          }}
                          className={`bm-btn bm-btn-sm ${showQuickCreate ? 'bm-btn-soft' : 'bm-btn-primary'}`}
                        >
                          <Plus size={13} />
                          <span>新建项目</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {canSwitchScope && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '7px 14px',
                        borderBottom: '1px solid var(--color-border)',
                        background: 'var(--color-surface)',
                      }}
                    >
                      <span style={{ fontSize: '11.5px', color: 'var(--color-text-secondary)' }}>
                        项目视角
                      </span>
                      <div className="bm-segmented" role="tablist" aria-label="快捷切换项目视角">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={projectScope === 'mine'}
                          onClick={() => handleSwitchHeaderScope('mine')}
                          className={`bm-segmented-item${projectScope === 'mine' ? ' is-active' : ''}`}
                          style={{ height: '24px', padding: '0 10px', fontSize: '11.5px' }}
                        >
                          我的
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={projectScope === 'all'}
                          onClick={() => handleSwitchHeaderScope('all')}
                          className={`bm-segmented-item${projectScope === 'all' ? ' is-active' : ''}`}
                          style={{ height: '24px', padding: '0 10px', fontSize: '11.5px' }}
                        >
                          全部
                        </button>
                      </div>
                    </div>
                  )}

                  {showQuickCreate && (
                    <div
                      style={{
                        padding: '10px 14px',
                        background: 'var(--color-primary-light)',
                        borderBottom: '1px solid var(--color-primary-border)',
                      }}
                    >
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <input
                          type="text"
                          value={newProjectName}
                          onChange={(e) => setNewProjectName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleQuickCreateProject();
                            }
                          }}
                          placeholder="输入新投标项目名称..."
                          autoFocus
                          className="bm-input bm-input-sm"
                          style={{ flex: 1 }}
                        />
                        <button
                          type="button"
                          onClick={() => void handleQuickCreateProject()}
                          disabled={!newProjectName.trim() || creatingProject}
                          className="bm-btn bm-btn-primary bm-btn-sm"
                        >
                          {creatingProject ? '创建中...' : '创建'}
                        </button>
                      </div>
                      {createError && (
                        <div style={{ fontSize: '12px', color: 'var(--color-danger)', marginTop: '6px' }}>
                          {createError}
                        </div>
                      )}
                    </div>
                  )}

                  <div style={{ maxHeight: '280px', overflowY: 'auto', padding: '6px' }}>
                    {projectsLoading && projects.length === 0 ? (
                      <div
                        style={{
                          padding: '22px 12px',
                          textAlign: 'center',
                          fontSize: '12.5px',
                          color: 'var(--color-text-secondary)',
                        }}
                      >
                        正在加载项目列表...
                      </div>
                    ) : projectsError && projects.length === 0 ? (
                      <div
                        style={{
                          padding: '22px 12px',
                          textAlign: 'center',
                          fontSize: '12.5px',
                          color: 'var(--color-danger)',
                        }}
                      >
                        加载失败：{projectsError}
                      </div>
                    ) : projects.length === 0 ? (
                      <div
                        style={{
                          padding: '22px 12px',
                          textAlign: 'center',
                          fontSize: '12.5px',
                          color: 'var(--color-text-secondary)',
                        }}
                      >
                        暂无投标项目，请在上方输入名称直接创建
                      </div>
                    ) : (
                      projects.map((p) => {
                        const isSelected = p.id === currentProjectId;
                        const st = getProjectDisplayStatus(p);
                        const itemOwnerTag = getProjectOwnerTag(p);
                        const projTasks = activeTasksByProject.get(p.id) || [];
                        const primaryTask = pickPrimaryTask(projTasks);
                        const taskPct = primaryTask ? formatTaskPercent(primaryTask.progress) : 0;
                        const taskStage = primaryTask ? getTaskStageText(primaryTask) : '';
                        return (
                          <button
                            key={p.id}
                            type="button"
                            title={
                              primaryTask
                                ? `${p.name}${itemOwnerTag ? `（负责人：${itemOwnerTag.label}）` : ''} · ${taskStage}${taskPct > 0 ? ` (${taskPct}%)` : ''}`
                                : `${p.name}${itemOwnerTag ? `（负责人：${itemOwnerTag.label}）` : ''}`
                            }
                            onClick={() => {
                              setCurrentProject(p.id);
                              setShowProjectMenu(false);
                              const targetWf = getProjectWorkflowState(p);
                              if ((currentPath === '/generate' || currentPath === '/export') && !targetWf.canAccessPath(currentPath)) {
                                navigate(targetWf.recommendedPath);
                              }
                            }}
                            className={`bm-menu-item${isSelected ? ' is-selected' : ''}`}
                            style={{ justifyContent: 'space-between', padding: '8px 10px', alignItems: 'center' }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                              <Check
                                size={14}
                                color={isSelected ? 'var(--color-primary)' : 'transparent'}
                                style={{ flexShrink: 0 }}
                              />
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                                  <span
                                    style={{
                                      fontSize: '13px',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                      minWidth: 0,
                                    }}
                                  >
                                    {p.name}
                                  </span>
                                  {itemOwnerTag && (
                                    <span
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '3px',
                                        fontSize: '10.5px',
                                        fontWeight: 500,
                                        padding: '0 5px',
                                        height: '18px',
                                        borderRadius: '999px',
                                        background: itemOwnerTag.isOther ? '#eff6ff' : 'var(--color-surface-muted)',
                                        color: itemOwnerTag.isOther ? '#1d4ed8' : 'var(--color-text-secondary)',
                                        border: itemOwnerTag.isOther
                                          ? '1px solid #bfdbfe'
                                          : '1px solid var(--color-border)',
                                        flexShrink: 0,
                                        whiteSpace: 'nowrap',
                                      }}
                                    >
                                      {itemOwnerTag.label}
                                    </span>
                                  )}
                                </div>
                                {primaryTask && (
                                  <div
                                    style={{
                                      fontSize: '11px',
                                      color: 'var(--color-primary)',
                                      fontWeight: 400,
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                      marginTop: '1px',
                                    }}
                                  >
                                    {taskStage}
                                    {projTasks.length > 1 ? `（+${projTasks.length - 1}）` : ''}
                                  </div>
                                )}
                              </div>
                            </div>
                            {primaryTask ? (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  fontSize: '11px',
                                  lineHeight: 1,
                                  padding: '4px 7px',
                                  borderRadius: '999px',
                                  background: 'var(--color-primary-light)',
                                  border: '1px solid var(--color-primary-border)',
                                  color: 'var(--color-primary-hover)',
                                  fontWeight: 600,
                                  flexShrink: 0,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                <Loader2 size={11} className="animate-spin" style={{ flexShrink: 0 }} />
                                <span>{taskPct > 0 ? `执行中 ${taskPct}%` : '执行中'}</span>
                              </span>
                            ) : (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  fontSize: '11.5px',
                                  color: 'var(--color-text-secondary)',
                                  fontWeight: 500,
                                  flexShrink: 0,
                                }}
                              >
                                <span
                                  style={{
                                    width: '6px',
                                    height: '6px',
                                    borderRadius: '50%',
                                    background: st.dotColor,
                                  }}
                                />
                                {st.label}
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>

                  {currentProjectId && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 14px',
                        borderTop: '1px solid var(--color-border)',
                        background: 'var(--color-surface-subtle)',
                        fontSize: '12px',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setCurrentProject(null);
                          setShowProjectMenu(false);
                          if (meta) {
                            navigate('/dashboard');
                          }
                        }}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                        style={{ height: '26px', padding: '0 6px', fontSize: '12px' }}
                      >
                        清除当前选择
                      </button>
                      {currentPath !== '/dashboard' && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowProjectMenu(false);
                            navigate('/dashboard');
                          }}
                          className="bm-btn bm-btn-ghost bm-btn-sm"
                          style={{
                            height: '26px',
                            padding: '0 6px',
                            fontSize: '12px',
                            color: 'var(--color-primary)',
                            fontWeight: 500,
                          }}
                        >
                          返回工作台 →
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {otherProjectActiveTasks.length > 0 && (
          <button
            type="button"
            onClick={handleClickOtherRunningCapsule}
            title={otherRunningTooltip}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: isMobile ? '4px' : '6px',
              height: '28px',
              padding: isMobile ? '0 8px' : '0 10px',
              borderRadius: 'var(--radius-pill)',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
              background: 'var(--color-primary-light)',
              border: '1px solid var(--color-primary-border)',
              color: 'var(--color-primary-hover)',
              whiteSpace: 'nowrap',
              flexShrink: 0,
              transition: 'all var(--transition-fast)',
            }}
          >
            <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0 }} />
            <span>{isMobile ? `${otherProjectActiveTasks.length}` : `后台运行中 (${otherProjectActiveTasks.length})`}</span>
          </button>
        )}
      </div>

      {/* Right: Connection Status (Electron only), User Menu & Window Controls */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: isMobile ? '4px' : '10px',
          flexShrink: 0,
          height: '100%',
        }}
      >
        {isElectron && (
          <>
            <button
              type="button"
              onClick={() => {
                setShowProjectMenu(false);
                setShowUserMenu(false);
                navigate('/settings?tab=connection');
              }}
              title={
                authRequired
                  ? `当前为团队服务端模式（${dbLabel} · ${getApiBase()}），点击管理服务连接`
                  : `当前为本地单机免登录模式（${dbLabel}），点击管理服务连接或切换远程团队服务器`
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                height: '32px',
                padding: '0 11px',
                borderRadius: 'var(--radius-pill)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
                border: authRequired
                  ? '1px solid var(--color-primary-border)'
                  : '1px solid var(--color-success-border)',
                background: authRequired ? 'var(--color-primary-light)' : 'var(--color-success-light)',
                color: authRequired ? 'var(--color-primary-hover)' : 'var(--color-success-hover)',
                whiteSpace: 'nowrap',
                transition: 'all var(--transition-fast)',
              }}
            >
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '50%',
                  background: authRequired ? 'var(--color-primary)' : 'var(--color-success)',
                }}
              />
              {authRequired ? <Server size={13} /> : <Laptop size={13} />}
              <span>{authRequired ? '团队服务端' : '本地单机'}</span>
            </button>

            <span
              aria-hidden="true"
              style={{ width: '1px', height: '18px', background: 'var(--color-border)' }}
            />
          </>
        )}

        {/* User Menu */}
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            aria-label={authRequired ? user?.name || '用户菜单' : user?.name || '本地单机'}
            title={authRequired ? user?.name || '用户菜单' : user?.name || '本地单机'}
            onClick={() => {
              setShowUserMenu(!showUserMenu);
              setShowProjectMenu(false);
            }}
            className="bm-btn bm-btn-ghost"
            style={{
              height: '32px',
              padding: isMobile ? '0 4px' : '0 8px 0 4px',
              gap: '8px',
              background: showUserMenu ? 'var(--color-surface-muted)' : undefined,
            }}
          >
            <span
              style={{
                width: '26px',
                height: '26px',
                borderRadius: '7px',
                background: authRequired ? 'var(--color-primary-light)' : 'var(--color-success-light)',
                border: authRequired
                  ? '1px solid var(--color-primary-border)'
                  : '1px solid var(--color-success-border)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
                flexShrink: 0,
              }}
            >
              {authRequired && user?.avatar ? (
                <img
                  src={user.avatar}
                  alt={user.name || '用户头像'}
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : authRequired ? (
                <User size={13} color="var(--color-primary)" />
              ) : (
                <Laptop size={13} color="var(--color-success)" />
              )}
            </span>
            {!isMobile && (
              <>
                <span style={{ fontSize: '13px', color: 'var(--color-text)', fontWeight: 500 }}>
                  {authRequired ? user?.name || '未登录' : user?.name || '本地单机'}
                </span>
                <ChevronDown size={13} color="var(--color-text-muted)" />
              </>
            )}
          </button>

          {showUserMenu && (
            <div
              className="bm-popover"
              style={
                isMobile
                  ? {
                      position: 'fixed',
                      top: 'calc(var(--header-height) + 6px)',
                      right: '12px',
                      width: 'min(224px, calc(100vw - 24px))',
                      zIndex: 120,
                    }
                  : {
                      position: 'absolute',
                      top: 'calc(100% + 8px)',
                      right: 0,
                      width: 'min(224px, calc(100vw - 24px))',
                      zIndex: 110,
                    }
              }
            >
              {!authRequired ? (
                <>
                  <div
                    style={{
                      padding: '11px 14px',
                      borderBottom: '1px solid var(--color-border)',
                      background: 'var(--color-surface-subtle)',
                    }}
                  >
                    <div style={{ fontSize: '12.5px', fontWeight: 600, color: 'var(--color-success-hover)' }}>
                      本地单机模式（免登录）
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                      数据保存在本机
                    </div>
                  </div>
                  <div style={{ padding: '6px' }}>
                    <button
                      type="button"
                      onClick={() => {
                        navigate('/settings');
                        setShowUserMenu(false);
                      }}
                      className="bm-menu-item"
                    >
                      <Settings size={14} />
                      <span>平台设置</span>
                    </button>
                    {isElectron && (
                      <button
                        type="button"
                        onClick={() => {
                          navigate('/settings?tab=connection');
                          setShowUserMenu(false);
                        }}
                        className="bm-menu-item"
                        style={{ color: 'var(--color-primary)' }}
                      >
                        <Server size={14} />
                        <span>切换远程团队服务器</span>
                      </button>
                    )}
                  </div>
                </>
              ) : user ? (
                <>
                  <div
                    style={{
                      padding: '11px 14px',
                      borderBottom: '1px solid var(--color-border)',
                      background: 'var(--color-surface-subtle)',
                    }}
                  >
                    <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                      {user.name}
                    </div>
                    <div
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        marginTop: '2px',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {user.email}
                    </div>
                  </div>
                  <div style={{ padding: '6px' }}>
                    <button
                      type="button"
                      onClick={() => {
                        navigate('/settings');
                        setShowUserMenu(false);
                      }}
                      className="bm-menu-item"
                    >
                      <User size={14} />
                      <span>个人设置</span>
                    </button>
                    {isElectron && (
                      <button
                        type="button"
                        onClick={() => {
                          navigate('/settings?tab=connection');
                          setShowUserMenu(false);
                        }}
                        className="bm-menu-item"
                      >
                        <Server size={14} />
                        <span>服务连接</span>
                      </button>
                    )}
                  </div>
                  <div style={{ padding: '6px', borderTop: '1px solid var(--color-border)' }}>
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="bm-menu-item is-danger"
                    >
                      <LogOut size={14} />
                      <span>退出登录</span>
                    </button>
                  </div>
                </>
              ) : (
                <div style={{ padding: '6px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      navigate('/login');
                      setShowUserMenu(false);
                    }}
                    className="bm-menu-item"
                    style={{ justifyContent: 'center', color: 'var(--color-primary)', fontWeight: 600 }}
                  >
                    前往登录
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {showWindowControls && (
          <>
            <span
              aria-hidden="true"
              style={{
                width: '1px',
                height: '18px',
                background: 'var(--color-border)',
                marginLeft: '4px',
              }}
            />
            <WindowControls />
          </>
        )}
      </div>
    </header>
  );
}
