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
  Menu,
} from 'lucide-react';
import { canReadAllProjects, useAppStore, type ProjectScope } from '../../stores/appStore';
import { useTaskStore } from '../../stores/taskStore';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../../utils/workflow';
import { hasPermission } from '../../utils/permissions';
import {
  authApi,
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
import Tooltip from '@/components/common/Tooltip';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { TabsCount } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn } from '@/lib/utils';

const TASK_TYPE_ROUTE_MAP: Record<string, string> = {
  tender_parse: '/interpret',
  tender_interpret: '/interpret',
  interpret_key_points: '/interpret',
  interpret_scoring_matrix: '/interpret',
  interpret_risk_alert: '/interpret',
  mandatory_extract: '/interpret',

  outline_gen: '/generate',
  structure_gen: '/generate',
  score_coverage_check: '/generate',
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
  volume_plan: '/export',
  volume_export: '/export',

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
  score_coverage_check: '评分项AI核对中',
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
  volume_plan: 'AI智能分册中',
  volume_export: '分册独立导出中',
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

type StepTone = 'primary' | 'success' | 'teal';

const pipelineMeta: Record<string, { label: string; step: number; tone: StepTone }> = {
  '/interpret': { label: '招标解读', step: 1, tone: 'primary' },
  '/generate': { label: '投标生成', step: 2, tone: 'success' },
  '/export': { label: '标书导出', step: 3, tone: 'teal' },
};

/** 面包屑里的步骤序号：环节色约 10% 的浅底 + 环节色文字 */
const STEP_BADGE_CLASS: Record<StepTone, string> = {
  primary: 'bg-primary/10 text-primary',
  success: 'bg-success/10 text-success-strong',
  teal: 'bg-teal/10 text-teal',
};

const otherPageMeta: Record<string, { label: string }> = {
  '/check': { label: '标书合规审查' },
  '/format': { label: 'Word 排版' },
  '/template-filler': { label: '需求书填充' },
  '/knowledge': { label: '知识库' },
  '/news': { label: '资讯中心' },
  '/admin': { label: '管理中心' },
  '/settings': { label: '平台设置' },
};

interface HeaderProps {
  /** 用户从菜单主动退出登录时、清除登录态之前调用 */
  onLogout?: () => void;
}

export default function Header({ onLogout }: HeaderProps) {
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
    toggleMobileSidebar,
  } = useAppStore();
  const canSwitchScope = canReadAllProjects(user, authRequired);
  const canCreateProject = hasPermission(user, 'project.create', authRequired);

  const currentPath = location.pathname;
  const searchParams = new URLSearchParams(location.search);
  const meta = pipelineMeta[currentPath];
  const subMeta = otherPageMeta[currentPath];

  const isCheckProjectMode = currentPath === '/check' && searchParams.get('mode') === 'project';
  const isProjectRequiredPage = Boolean(meta) || isCheckProjectMode;
  const showProjectSelector = isProjectRequiredPage;

  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showQuickCreate, setShowQuickCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState('');

  const [showUserMenu, setShowUserMenu] = useState(false);
  const [apiBaseKey, setApiBaseKey] = useState<string>(() => getApiBase());

  const isElectron = isElectronApp();
  const showWindowControls = shouldShowCustomWindowControls();
  const lastRefreshContextKeyRef = useRef<string>('');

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

  // 点击触发按钮切换；点外部、按 Esc 由弹出层自行关闭
  const handleProjectMenuOpenChange = (nextOpen: boolean) => {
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
    onLogout?.();
    // 同时通知后端销毁 session（fire-and-forget，失败不阻塞本地登出）
    authApi.logout().catch(() => undefined);
    logout();
    setShowUserMenu(false);
    navigate('/login');
  };

  const needsProjectAttention = isProjectRequiredPage && !currentProjectId;
  const userLabel = authRequired ? user?.name || '用户菜单' : user?.name || '本地单机';

  return (
    <header
      className={cn(
        isElectron && 'bm-titlebar-drag',
        'relative flex h-(--header-height) min-h-(--header-height) shrink-0 items-center justify-between gap-2 border-b bg-card px-3 md:gap-4 md:px-6',
        showWindowControls && 'md:pr-0',
      )}
    >
      {/* 左侧：手机端导航按钮 + 面包屑 + 当前项目胶囊 */}
      <div className="flex min-w-0 flex-1 items-center gap-2 md:gap-4">
        <Button
          variant="ghost"
          size="icon"
          type="button"
          onClick={() => {
            setShowProjectMenu(false);
            setShowUserMenu(false);
            toggleMobileSidebar();
          }}
          aria-label="打开导航菜单"
          className="relative -ml-1 shrink-0 text-foreground hover:not-disabled:text-foreground md:hidden"
        >
          <Menu />
          {hasAnyActiveTask && (
            <span
              className="absolute top-1.75 right-1.75 size-1.75 animate-pulse rounded-full border-[1.5px] border-card bg-primary"
              aria-hidden="true"
            />
          )}
        </Button>

        <nav className="flex min-w-0 shrink-0 items-center gap-1.5 text-sm" aria-label="页面位置">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            onClick={() => navigate('/dashboard')}
            className={cn(
              'h-7 px-2 py-0 text-sm max-md:px-1.5',
              !meta && !subMeta
                ? 'font-semibold text-foreground hover:not-disabled:text-foreground'
                : 'font-medium text-muted-foreground hover:not-disabled:text-muted-foreground max-md:hidden',
            )}
          >
            <LayoutDashboard />
            <span>工作台</span>
          </Button>

          {meta && (
            <>
              <ChevronRight className="size-3.5 text-muted-foreground/50 max-md:hidden" />
              <span className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap text-foreground">
                <span
                  className={cn(
                    'inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-2xs font-bold',
                    STEP_BADGE_CLASS[meta.tone],
                  )}
                >
                  {meta.step}
                </span>
                {meta.label}
              </span>
            </>
          )}

          {subMeta && (
            <>
              <ChevronRight className="size-3.5 text-muted-foreground/50 max-md:hidden" />
              <span className="truncate font-semibold text-foreground max-md:max-w-42">{subMeta.label}</span>
            </>
          )}
        </nav>

        {showProjectSelector && (
          <>
            <span className="h-4.5 w-0.25 shrink-0 bg-border max-md:hidden" aria-hidden="true" />

            <Popover open={showProjectMenu} onOpenChange={handleProjectMenuOpenChange}>
              {/* 名称会截断，完整项目名与负责人放在悬浮提示里；外层 span 作为顶栏的弹性项，需要 min-w-0 才能随胶囊收缩。
                  项目面板打开期间不弹出提示（提示朝下弹出，会盖住面板顶部） */}
              <Tooltip
                placement="bottom"
                disabled={showProjectMenu}
                wrapperClassName="min-w-0"
                content={
                  currentProject
                    ? `当前项目：${currentProject.name}${currentProjectOwnerTag ? `（负责人：${currentProjectOwnerTag.label}）` : ''}（点击切换或新建）`
                    : '点击选择或新建投标项目'
                }
              >
                <PopoverTrigger asChild>
                  <Button
                    variant="secondary"
                    type="button"
                    className={cn(
                      // 手机端视觉高度不变，透明外扩把点击区域补到 36px
                      'relative h-8 max-w-[min(180px,44vw)] min-w-0 shrink gap-1.5 rounded-full px-2.5 text-xs font-normal text-foreground after:absolute after:-inset-y-0.5 after:inset-x-0 md:gap-2 md:px-3 md:pointer-fine:after:hidden',
                      currentProjectOwnerTag ? 'md:max-w-115' : 'md:max-w-95',
                      needsProjectAttention
                        ? 'border-warning/40 bg-warning-soft text-warning-strong shadow-none hover:not-disabled:border-warning/60 hover:not-disabled:bg-warning-soft hover:not-disabled:text-warning-strong'
                        : showProjectMenu
                          ? 'border-primary-border bg-primary-soft shadow-none hover:not-disabled:border-primary-border hover:not-disabled:bg-primary-soft hover:not-disabled:text-foreground'
                          : currentProject
                            ? 'hover:not-disabled:text-foreground'
                            : 'border-border bg-muted/50 shadow-none hover:not-disabled:text-foreground',
                    )}
                  >
                    <FolderOpen
                      className={cn(
                        'size-3.5 shrink-0',
                        needsProjectAttention ? 'text-warning' : currentProject ? 'text-primary' : 'text-muted-foreground',
                      )}
                    />

                    {currentProject ? (
                      <>
                        <span className="max-w-[min(120px,30vw)] truncate font-semibold text-foreground md:max-w-50">
                          {currentProject.name}
                        </span>
                        {currentProjectOwnerTag && (
                          <span
                            className={cn(
                              'inline-flex max-w-26 shrink-0 items-center gap-1 truncate rounded-full px-2 py-0.5 text-2xs font-medium max-md:hidden',
                              currentProjectOwnerTag.isOther
                                ? 'border border-primary-border bg-primary-soft text-primary-strong'
                                : 'border bg-muted text-muted-foreground',
                            )}
                          >
                            <User className="size-3 shrink-0" />
                            <span className="truncate">{currentProjectOwnerTag.label}</span>
                          </span>
                        )}
                        {currentStatus && (
                          <span className="inline-flex shrink-0 items-center gap-1.5 border-l pl-2 text-xs font-medium text-muted-foreground max-md:hidden">
                            <span
                              className="size-1.5 shrink-0 rounded-full"
                              style={{ background: currentStatus.dotColor }}
                            />
                            {currentStatus.label}
                          </span>
                        )}
                      </>
                    ) : (
                      <span
                        className={cn(
                          'truncate font-medium',
                          needsProjectAttention ? 'text-warning-strong' : 'text-muted-foreground',
                        )}
                      >
                        {projects.length === 0 ? (
                          '新建项目'
                        ) : (
                          <>
                            <span className="md:hidden">选择项目</span>
                            <span className="max-md:hidden">选择当前投标项目</span>
                          </>
                        )}
                      </span>
                    )}

                    <ChevronDown
                      className={cn(
                        'size-3.5 shrink-0 transition-transform',
                        needsProjectAttention ? 'text-warning' : 'text-muted-foreground/70',
                        showProjectMenu && 'rotate-180',
                      )}
                    />
                  </Button>
                </PopoverTrigger>
              </Tooltip>

              <PopoverContent align="start" sideOffset={8} className="w-[min(396px,calc(100vw-1.5rem))] p-0">
                <div className="flex items-center justify-between border-b bg-muted/50 px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-foreground">切换投标项目</span>
                    <TabsCount>{projects.length}</TabsCount>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Tooltip content="刷新项目列表">
                      <Button
                        variant="secondary"
                        size="icon-sm"
                        type="button"
                        onClick={handleManualRefreshProjects}
                        disabled={projectsLoading}
                        aria-label="刷新项目列表"
                      >
                        <RefreshCw className={cn(projectsLoading && 'animate-spin')} />
                      </Button>
                    </Tooltip>
                    {canCreateProject && (
                      <Button
                        variant={showQuickCreate ? 'soft' : 'primary'}
                        size="sm"
                        type="button"
                        onClick={() => {
                          setShowQuickCreate((v) => !v);
                          setCreateError('');
                        }}
                      >
                        <Plus />
                        <span>新建项目</span>
                      </Button>
                    )}
                  </div>
                </div>

                {canSwitchScope && (
                  <div className="flex items-center justify-between gap-2 border-b bg-card px-3.5 py-2">
                    <span className="text-2xs text-muted-foreground">项目视角</span>
                    <ToggleGroup
                      type="single"
                      variant="segmented"
                      size="sm"
                      rovingFocus={false}
                      aria-label="快捷切换项目视角"
                      value={projectScope}
                      onValueChange={(next) => {
                        // 再次点击已选中项时取值为空：按点了当前视角处理（列表未加载时会重新拉取）
                        handleSwitchHeaderScope((next || projectScope) as ProjectScope);
                      }}
                    >
                      <ToggleGroupItem value="mine">我的</ToggleGroupItem>
                      <ToggleGroupItem value="all">全部</ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                )}

                {showQuickCreate && (
                  <div className="border-b border-b-primary-border bg-primary-soft px-3.5 py-2.5">
                    <div className="flex items-center gap-1.5">
                      <Input
                        size="sm"
                        type="text"
                        value={newProjectName}
                        onChange={(e) => setNewProjectName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleQuickCreateProject();
                          }
                        }}
                        placeholder="输入新投标项目名称..."
                        aria-label="新投标项目名称"
                        autoFocus
                        className="flex-1"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        onClick={() => void handleQuickCreateProject()}
                        disabled={!newProjectName.trim() || creatingProject}
                      >
                        {creatingProject ? '创建中...' : '创建'}
                      </Button>
                    </div>
                    {createError && <div className="mt-1.5 text-xs text-destructive">{createError}</div>}
                  </div>
                )}

                {/* 高度正好放下 8 行（每行 36px + 上下内边距 6px），超出的项目滚动查看，不会露出半行 */}
                <div className="max-h-75 overflow-y-auto p-1.5">
                  {projectsLoading && projects.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-muted-foreground">正在加载项目列表...</div>
                  ) : projectsError && projects.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-destructive">加载失败：{projectsError}</div>
                  ) : projects.length === 0 ? (
                    <div className="px-3 py-6 text-center text-xs text-muted-foreground">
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
                        <Button
                          key={p.id}
                          variant="ghost"
                          type="button"
                          // 行内名称、负责人、任务阶段都会截断，完整内容放在 title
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
                          className={cn(
                            'h-auto min-h-9 w-full justify-between gap-2 rounded-sm border-0 px-2.5 py-2 text-left text-sm',
                            isSelected
                              ? 'bg-primary-soft font-semibold text-primary-strong hover:not-disabled:bg-primary-soft hover:not-disabled:text-primary-strong'
                              : 'font-normal text-body',
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <Check className={cn('size-3.5 shrink-0 text-primary', !isSelected && 'invisible')} />
                            <span className="min-w-0 flex-1">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span className="min-w-0 truncate">{p.name}</span>
                                {itemOwnerTag && (
                                  <span
                                    className={cn(
                                      'inline-flex h-4.5 max-w-26 shrink-0 items-center gap-1 truncate rounded-full px-1.5 py-0 text-2xs font-medium',
                                      itemOwnerTag.isOther
                                        ? 'border border-primary-border bg-primary-soft text-primary-strong'
                                        : 'border bg-muted text-muted-foreground',
                                    )}
                                  >
                                    {itemOwnerTag.label}
                                  </span>
                                )}
                              </span>
                              {primaryTask && (
                                <span className="mt-0.5 block truncate text-2xs font-normal text-primary">
                                  {taskStage}
                                  {projTasks.length > 1 ? `（+${projTasks.length - 1}）` : ''}
                                </span>
                              )}
                            </span>
                          </span>
                          {primaryTask ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary-border bg-primary-soft px-2 py-1 text-2xs leading-none font-semibold whitespace-nowrap text-primary-strong">
                              <Spinner aria-hidden="true" className="size-3 shrink-0" />
                              <span>{taskPct > 0 ? `执行中 ${taskPct}%` : '执行中'}</span>
                            </span>
                          ) : (
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                              <span className="size-1.5 rounded-full" style={{ background: st.dotColor }} />
                              {st.label}
                            </span>
                          )}
                        </Button>
                      );
                    })
                  )}
                </div>

                {currentProjectId && (
                  <div className="flex items-center justify-between border-t bg-muted/50 px-3.5 py-2 text-xs">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setCurrentProject(null);
                        setShowProjectMenu(false);
                        if (meta) {
                          navigate('/dashboard');
                        }
                      }}
                      className="h-6.5 px-1.5 py-0 text-xs"
                    >
                      清除当前选择
                    </Button>
                    {currentPath !== '/dashboard' && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() => {
                          setShowProjectMenu(false);
                          navigate('/dashboard');
                        }}
                        className="h-6.5 px-1.5 py-0 text-xs font-medium text-primary hover:not-disabled:text-primary"
                      >
                        返回工作台 →
                      </Button>
                    )}
                  </div>
                )}
              </PopoverContent>
            </Popover>
          </>
        )}

        {otherProjectActiveTasks.length > 0 && (
          <Tooltip content={otherRunningTooltip} placement="bottom">
            <Button
              variant="soft"
              type="button"
              onClick={handleClickOtherRunningCapsule}
              className="relative h-7 gap-1 rounded-full px-2 text-xs font-semibold text-primary-strong after:absolute after:-inset-y-1 after:inset-x-0 md:gap-1.5 md:px-2.5 md:pointer-fine:after:hidden"
            >
              <Spinner aria-hidden="true" className="size-3 shrink-0" />
              <span className="md:hidden">{otherProjectActiveTasks.length}</span>
              <span className="max-md:hidden">后台运行中 ({otherProjectActiveTasks.length})</span>
            </Button>
          </Tooltip>
        )}
      </div>

      {/* 右侧：用户菜单与窗口控制（连接模式不在顶栏常驻展示：用户菜单里已显示当前模式，并提供「服务连接」入口） */}
      <div className="flex h-full shrink-0 items-center gap-1 md:gap-2.5">
        <DropdownMenu
          open={showUserMenu}
          onOpenChange={(open) => {
            setShowUserMenu(open);
            setShowProjectMenu(false);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              type="button"
              aria-label={userLabel}
              className={cn(
                'min-w-9 gap-2 px-1 py-0 md:h-8 md:pr-2 md:pl-1',
                showUserMenu && 'bg-muted hover:not-disabled:bg-muted',
              )}
            >
              <span
                className={cn(
                  'inline-flex size-6.5 shrink-0 items-center justify-center overflow-hidden rounded-sm',
                  authRequired ? 'border border-primary-border bg-primary-soft' : 'border border-success-border bg-success-soft',
                )}
              >
                {authRequired && user?.avatar ? (
                  <img className="size-full object-cover" src={user.avatar} alt={user.name || '用户头像'} />
                ) : authRequired ? (
                  <User className="text-primary" />
                ) : (
                  <Laptop className="text-success" />
                )}
              </span>
              <span className="text-sm font-medium text-foreground max-md:hidden">
                {authRequired ? user?.name || '未登录' : user?.name || '本地单机'}
              </span>
              <ChevronDown className="text-muted-foreground/70 max-md:hidden" />
            </Button>
          </DropdownMenuTrigger>

          <DropdownMenuContent align="end" sideOffset={8} className="w-56 p-0">
            {!authRequired ? (
              <>
                <DropdownMenuLabel className="border-b bg-muted/50 px-3.5 py-3 font-normal">
                  <div className="text-xs font-semibold text-success-strong">本地单机模式（免登录）</div>
                  <div className="mt-0.5 text-xs text-muted-foreground">数据保存在本机</div>
                </DropdownMenuLabel>
                <DropdownMenuGroup className="p-1.5">
                  <DropdownMenuItem onSelect={() => navigate('/settings')}>
                    <Settings className="size-3.5" />
                    <span>平台设置</span>
                  </DropdownMenuItem>
                  {isElectron && (
                    <DropdownMenuItem
                      onSelect={() => navigate('/settings?tab=connection')}
                      className="text-primary focus:text-primary"
                    >
                      <Server className="size-3.5 text-primary" />
                      <span>切换远程团队服务器</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              </>
            ) : user ? (
              <>
                <DropdownMenuLabel className="border-b bg-muted/50 px-3.5 py-3 font-normal">
                  <div className="text-sm font-semibold text-foreground">{user.name}</div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">{user.email}</div>
                </DropdownMenuLabel>
                <DropdownMenuGroup className="p-1.5">
                  <DropdownMenuItem onSelect={() => navigate('/settings')}>
                    <User className="size-3.5" />
                    <span>个人设置</span>
                  </DropdownMenuItem>
                  {isElectron && (
                    <DropdownMenuItem onSelect={() => navigate('/settings?tab=connection')}>
                      <Server className="size-3.5" />
                      <span>服务连接</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
                <DropdownMenuSeparator className="mx-0 my-0" />
                <DropdownMenuGroup className="p-1.5">
                  <DropdownMenuItem variant="danger" onSelect={handleLogout}>
                    <LogOut className="size-3.5" />
                    <span>退出登录</span>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            ) : (
              <DropdownMenuGroup className="p-1.5">
                <DropdownMenuItem
                  onSelect={() => navigate('/login')}
                  className="justify-center font-semibold text-primary focus:text-primary"
                >
                  前往登录
                </DropdownMenuItem>
              </DropdownMenuGroup>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {showWindowControls && (
          <>
            <span className="ml-1 h-4.5 w-0.25 bg-border" aria-hidden="true" />
            <WindowControls />
          </>
        )}
      </div>
    </header>
  );
}
