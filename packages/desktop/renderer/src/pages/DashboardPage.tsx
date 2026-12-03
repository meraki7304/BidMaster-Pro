import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FileSearch,
  PenTool,
  Download,
  Wand2,
  Plus,
  ArrowRight,
  CheckCircle2,
  Check,
  Clock,
  Newspaper,
  FolderOpen,
  Activity,
  AlertCircle,
  ShieldAlert,
  Search,
  X,
  Lock,
  RefreshCw,
  Trash2,
  RotateCcw,
  Archive,
  Settings,
  Sparkles,
  User,
} from 'lucide-react';
import {
  getApiErrorMessage,
  getValidStoredToken,
  llmApi,
  projectApi,
  type BackgroundTaskResponse,
  type Project,
} from '../services/api';
import { canReadAllProjects, useAppStore, type ProjectScope } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { hasPermission } from '../utils/permissions';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../utils/workflow';
import { Alert, AlertAction, AlertClose, AlertDescription } from '@/components/ui/alert';
import { Badge, BadgeDot } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemActions, ItemButton, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { TabsCount } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import IconTile from '@/components/common/IconTile';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import PageHelpGuide from '@/components/common/PageHelpGuide';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { toneSolidBg, toneText, toneTextStrong, type AccentTone } from '@/lib/tone';
import { cn } from '@/lib/utils';

type StatusFilter = 'all' | 'in_progress' | 'pending' | 'completed';

// 后台任务与流程环节按环节着色：解读 / 资讯主色、生成绿色、审查琥珀色、导出青色
type DashboardTone = Extract<AccentTone, 'primary' | 'success' | 'warning' | 'teal' | 'neutral'>;

interface DashboardTaskVisualMeta {
  route: string;
  tone: DashboardTone;
  fallbackLabel: string;
}

const DASHBOARD_TASK_TYPE_META: Record<string, DashboardTaskVisualMeta> = {
  tender_parse: { route: '/interpret', tone: 'primary', fallbackLabel: '招标文件解析中' },
  tender_interpret: { route: '/interpret', tone: 'primary', fallbackLabel: '全量 AI 解读中' },
  interpret_key_points: { route: '/interpret', tone: 'primary', fallbackLabel: '重点条款提炼中' },
  interpret_scoring_matrix: { route: '/interpret', tone: 'primary', fallbackLabel: '评分细则提取中' },
  interpret_risk_alert: { route: '/interpret', tone: 'primary', fallbackLabel: '深度风险扫描中' },
  mandatory_extract: { route: '/interpret', tone: 'primary', fallbackLabel: '实质性条款扫描中' },

  outline_gen: { route: '/generate', tone: 'success', fallbackLabel: '标书目录生成中' },
  structure_gen: { route: '/generate', tone: 'success', fallbackLabel: '套用章节模板中' },
  multi_agent_pipeline: { route: '/generate', tone: 'success', fallbackLabel: '全流程自动生成中' },
  agent_pipeline: { route: '/generate', tone: 'success', fallbackLabel: '全流程自动生成中' },
  agent_pipeline_resume: { route: '/generate', tone: 'success', fallbackLabel: '继续全流程自动生成中' },
  batch_chapter_gen: { route: '/generate', tone: 'success', fallbackLabel: '批量撰写章节中' },
  chapter_gen: { route: '/generate', tone: 'success', fallbackLabel: '章节正文撰写中' },
  chapter_expand: { route: '/generate', tone: 'success', fallbackLabel: '章节扩写润色中' },
  chapter_image_gen: { route: '/generate', tone: 'success', fallbackLabel: '章节 AI 配图生成中' },

  full_check: { route: '/check?mode=project', tone: 'warning', fallbackLabel: '全面合规审查中' },
  upload_full_check: { route: '/check?mode=project', tone: 'warning', fallbackLabel: '标书全面审查中' },
  single_check: { route: '/check?mode=project', tone: 'warning', fallbackLabel: '单项合规审查中' },
  upload_single_check: { route: '/check?mode=project', tone: 'warning', fallbackLabel: '单项合规审查中' },
  selfcheck_rerun: { route: '/check?mode=project', tone: 'warning', fallbackLabel: '废标自查补跑中' },

  project_format_check: { route: '/export', tone: 'teal', fallbackLabel: '版式合规预检中' },
  project_export: { route: '/export', tone: 'teal', fallbackLabel: '标书文件导出中' },

  news_crawl: { route: '/news', tone: 'primary', fallbackLabel: '商机资讯采集中' },
  news_ai_pick: { route: '/news', tone: 'primary', fallbackLabel: 'AI 挑标中' },
  news_task_run: { route: '/news', tone: 'primary', fallbackLabel: '监控任务采集中' },
  news_semantic_filter: { route: '/news', tone: 'primary', fallbackLabel: 'AI 筛选高匹配商机中' },
  news_refresh_hot: { route: '/news', tone: 'primary', fallbackLabel: '刷新今日热点商机中' },
  news_to_project: { route: '/news', tone: 'primary', fallbackLabel: '商机一键立项中' },
};

const DEFAULT_TASK_VISUAL_META: DashboardTaskVisualMeta = {
  route: '/interpret',
  tone: 'primary',
  fallbackLabel: '后台任务执行中',
};

function formatTaskPercent(progress?: number): number {
  if (typeof progress !== 'number' || !Number.isFinite(progress) || progress <= 0) return 0;
  const pct = progress <= 1 ? Math.round(progress * 100) : Math.round(progress);
  return Math.max(0, Math.min(100, pct));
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

function getDashboardTaskMeta(task: BackgroundTaskResponse, fallbackRoute: string): DashboardTaskVisualMeta {
  if (task.task_type && DASHBOARD_TASK_TYPE_META[task.task_type]) {
    return DASHBOARD_TASK_TYPE_META[task.task_type];
  }
  return { ...DEFAULT_TASK_VISUAL_META, route: fallbackRoute };
}

const pipelineSteps: Array<{ path: string; icon: typeof FileSearch; label: string; tone: DashboardTone }> = [
  {
    path: '/interpret',
    icon: FileSearch,
    label: '招标解读',
    tone: 'primary',
  },
  {
    path: '/generate',
    icon: PenTool,
    label: '投标生成',
    tone: 'success',
  },
  {
    path: '/export',
    icon: Download,
    label: '标书导出',
    tone: 'teal',
  },
];

const quickActions: Array<{
  path: string;
  icon: typeof FileSearch;
  label: string;
  desc: string;
  tone: DashboardTone;
}> = [
  { path: '/check?mode=upload', icon: ShieldAlert, label: '外部标书对比', desc: '上传外部招标/投标文件做合规对比', tone: 'warning' },
  { path: '/format?tab=format', icon: Wand2, label: 'Word 排版', desc: '上传 Word 套用标书样式模板', tone: 'neutral' },
  { path: '/news', icon: Newspaper, label: '浏览今日商机', desc: '查看最新招投标热点资讯', tone: 'success' },
];

// 以下类名表按环节色调取值（Tailwind 只能扫描到完整的字面量类名）
/** 后台任务进度条按钮：环节浅底 + 淡描边 + 环节色文字，悬停时描边加深 */
const TASK_PILL_CLASS: Record<DashboardTone, string> = {
  primary:
    'border-primary/20 bg-primary-soft text-primary hover:not-disabled:border-primary/40 hover:not-disabled:bg-primary-soft hover:not-disabled:text-primary',
  success:
    'border-success/20 bg-success-soft text-success-strong hover:not-disabled:border-success/40 hover:not-disabled:bg-success-soft hover:not-disabled:text-success-strong',
  warning:
    'border-warning/20 bg-warning-soft text-warning-strong hover:not-disabled:border-warning/40 hover:not-disabled:bg-warning-soft hover:not-disabled:text-warning-strong',
  teal: 'border-teal/20 bg-teal-soft text-teal hover:not-disabled:border-teal/40 hover:not-disabled:bg-teal-soft hover:not-disabled:text-teal',
  neutral:
    'border-border bg-muted text-muted-foreground hover:not-disabled:border-input hover:not-disabled:bg-muted hover:not-disabled:text-muted-foreground',
};

/** 流程条中“当前阶段”卡片的描边与浅底 */
const STEP_ACTIVE_CLASS: Record<DashboardTone, string> = {
  primary: 'border-primary/35 bg-primary-soft hover:not-disabled:bg-primary-soft',
  success: 'border-success/35 bg-success-soft hover:not-disabled:bg-success-soft',
  warning: 'border-warning/35 bg-warning-soft hover:not-disabled:bg-warning-soft',
  teal: 'border-teal/35 bg-teal-soft hover:not-disabled:bg-teal-soft',
  neutral: 'border-input bg-muted hover:not-disabled:bg-muted',
};

/** 流程条序号圆点的实色描边（已完成 / 当前阶段） */
const STEP_DOT_BORDER_CLASS: Record<DashboardTone, string> = {
  primary: 'border-primary',
  success: 'border-success',
  warning: 'border-warning',
  teal: 'border-teal',
  neutral: 'border-muted-foreground',
};

function isProjectPendingStart(project: Project): boolean {
  if (project.status !== 'created') return false;
  if (project.workflow) {
    return (
      !project.workflow.has_tender_doc &&
      !project.workflow.has_parsed_doc &&
      !project.workflow.interpret_completed
    );
  }
  return true;
}

function isProjectCompletedOrArchived(project: Project): boolean {
  return project.status === 'completed' || project.status === 'archived';
}

function matchesStatusFilter(project: Project, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pending') return isProjectPendingStart(project);
  if (filter === 'completed') return isProjectCompletedOrArchived(project);
  return !isProjectCompletedOrArchived(project) && !isProjectPendingStart(project);
}

function formatCreatedDate(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatRecentActivity(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 0) return formatCreatedDate(value);
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return '昨天';
  if (diffDay < 7) return `${diffDay} 天前`;
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function getProjectOwnerBadge(
  project: Project,
  currentUserId: string | null | undefined,
  scope: ProjectScope,
  authRequired: boolean,
): { label: string; isOther: boolean } | null {
  if (!authRequired) return null;
  const isOther = Boolean(project.user_id && currentUserId && project.user_id !== currentUserId);
  if (scope !== 'all' && !isOther) return null;
  const rawName = (project.owner_name || project.owner_email || '').trim();
  if (!isOther) {
    return {
      label: rawName ? `负责人：${rawName}（我）` : '我的项目',
      isOther: false,
    };
  }
  return {
    label: `负责人：${rawName || '其他成员'}`,
    isOther: true,
  };
}

export default function DashboardPage() {
  const {
    projects,
    projectsLoaded,
    projectsLoading,
    projectsError,
    projectScope,
    user,
    authRequired,
    refreshProjects,
    upsertProject,
    removeProject,
    setCurrentProject,
    currentProjectId,
  } = useAppStore();
  const canSwitchScope = canReadAllProjects(user, authRequired);
  const canDeleteProject = hasPermission(user, 'project.delete', authRequired);
  const canCreateProject = hasPermission(user, 'project.create', authRequired);
  const canUpdateProject = hasPermission(user, 'project.update', authRequired);
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);
  const [showCreate, setShowCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [llmReady, setLlmReady] = useState<boolean | null>(null);
  const [llmGuideDismissed, setLlmGuideDismissed] = useState(false);
  const activeTasks = useTaskStore((s) => s.activeTasks);
  const navigate = useNavigate();

  const activeTasksByProject = useMemo(() => {
    const map = new Map<string, BackgroundTaskResponse[]>();
    for (const task of activeTasks) {
      if (task.status !== 'pending' && task.status !== 'running') continue;
      const pid = task.project_id ? String(task.project_id) : '';
      if (!pid) continue;
      const bucket = map.get(pid);
      if (bucket) {
        bucket.push(task);
      } else {
        map.set(pid, [task]);
      }
    }
    return map;
  }, [activeTasks]);

  const loadProjects = async () => {
    try {
      await refreshProjects();
    } catch (e) {
      console.error('加载项目列表失败', e);
    }
  };

  const handleSwitchScope = (nextScope: ProjectScope) => {
    if (!canSwitchScope) return;
    if (nextScope === projectScope && projectsLoaded) return;
    setConfirmDeleteId(null);
    setActionError('');
    void refreshProjects(nextScope).catch((e) => {
      console.error('切换项目视角失败', e);
    });
  };

  useEffect(() => {
    const state = useAppStore.getState();
    const hasValidToken = Boolean(state.token || getValidStoredToken());
    if (state.authRequired && !hasValidToken) {
      return;
    }
    if (!state.projectsLoading) {
      void loadProjects();
    }
    let cancelled = false;
    llmApi
      .getReadiness()
      .then((res) => {
        if (!cancelled && typeof res.data?.llm_ready === 'boolean') {
          setLlmReady(res.data.llm_ready);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const handleDeleteProject = async (projectId: string) => {
    if (!canDeleteProject || deletingId) return;
    setDeletingId(projectId);
    setActionError('');
    try {
      await projectApi.delete(projectId);
      removeProject(projectId);
      setConfirmDeleteId(null);
      void refreshProjects().catch(() => undefined);
    } catch (e) {
      setActionError(getApiErrorMessage(e, '删除项目失败'));
    } finally {
      setDeletingId(null);
    }
  };

  const handleArchiveProject = async (projectId: string) => {
    if (!canUpdateProject || archivingId || restoringId || deletingId) return;
    setArchivingId(projectId);
    setActionError('');
    try {
      await projectApi.updateStatus(projectId, 'archived');
      await refreshProjects();
    } catch (e) {
      setActionError(getApiErrorMessage(e, '归档项目失败'));
    } finally {
      setArchivingId(null);
    }
  };

  const handleRestoreArchivedProject = async (projectId: string) => {
    if (!canUpdateProject || restoringId || archivingId || deletingId) return;
    setRestoringId(projectId);
    setActionError('');
    try {
      await projectApi.updateStatus(projectId, 'created');
      await refreshProjects();
    } catch (e) {
      setActionError(getApiErrorMessage(e, '恢复归档项目失败'));
    } finally {
      setRestoringId(null);
    }
  };

  const handleCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!canCreateProject || !trimmed || creating) return;
    setCreating(true);
    setCreateError('');
    try {
      const res = await projectApi.create(trimmed);
      const newId = res.data?.project_id || res.data?.id;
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
      }
      setNewProjectName('');
      setShowCreate(false);
      void refreshProjects().catch(() => undefined);
    } catch (e) {
      console.error('创建项目失败', e);
      setCreateError(getApiErrorMessage(e, '创建项目失败，请检查服务连接'));
    } finally {
      setCreating(false);
    }
  };

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const currentProjectOwnerBadge = currentProject
    ? getProjectOwnerBadge(currentProject, user?.id, projectScope, authRequired)
    : null;
  const currentProjectTasks = currentProject ? activeTasksByProject.get(currentProject.id) || [] : [];
  const currentProjectPrimaryTask = pickPrimaryTask(currentProjectTasks);
  const currentWorkflow = getProjectWorkflowState(currentProject);
  const currentStep = currentWorkflow.currentStageIndex;
  const activeStepMeta =
    pipelineSteps.find((s) => s.path === currentWorkflow.recommendedPath) || pipelineSteps[0];
  const isCurrentArchived = currentProject?.status === 'archived';
  const isCurrentCompleted = currentProject?.status === 'completed';
  const isCurrentDone =
    isCurrentCompleted || (isCurrentArchived && currentWorkflow.getStep(3).unlocked);

  const totalProjects = projects.length;
  const completedProjects = projects.filter(isProjectCompletedOrArchived).length;
  const pendingProjects = projects.filter(isProjectPendingStart).length;
  const inProgressProjects = projects.filter(
    (p) => !isProjectCompletedOrArchived(p) && !isProjectPendingStart(p),
  ).length;

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (!matchesStatusFilter(p, statusFilter)) return false;
      if (q) {
        const nameHit = p.name.toLowerCase().includes(q);
        const ownerHit =
          projectScope === 'all' &&
          ((p.owner_name || '').toLowerCase().includes(q) ||
            (p.owner_email || '').toLowerCase().includes(q));
        if (!nameHit && !ownerHit) return false;
      }
      return true;
    });
  }, [projects, statusFilter, searchQuery, projectScope]);

  const kpiCards: Array<{
    key: StatusFilter;
    icon: typeof FolderOpen;
    label: string;
    value: number;
    hint: string;
  }> = [
    {
      key: 'all',
      icon: FolderOpen,
      label: '全部项目',
      value: totalProjects,
      hint: '全部投标项目',
    },
    {
      key: 'in_progress',
      icon: Activity,
      label: '进行中',
      value: inProgressProjects,
      hint: '解读 / 生成 / 导出阶段',
    },
    {
      key: 'pending',
      icon: Clock,
      label: '待启动',
      value: pendingProjects,
      hint: '尚未上传招标文件',
    },
    {
      key: 'completed',
      icon: CheckCircle2,
      label: '完成/归档',
      value: completedProjects,
      hint: '已完成或已归档（含中途归档）',
    },
  ];

  const openCreateBar = () => {
    setShowCreate(true);
    setNewProjectName('');
    setCreateError('');
  };

  const closeCreateBar = () => {
    setShowCreate(false);
    setNewProjectName('');
    setCreateError('');
  };

  return (
    <PageContainer>
      {/* 1. 页头 */}
      <PageHeader
        title="工作台"
        description="管理投标项目与实时进度"
        actions={
          <>
            <PageHelpGuide moduleKey="dashboard" />
            {canSwitchScope && (
              <ToggleGroup
                type="single"
                variant="segmented"
                rovingFocus={false}
                aria-label="项目视角切换"
                value={projectScope}
                onValueChange={(next) => {
                  // 再次点击已选中项时 Radix 给出空值：按原逻辑视为点了当前视角（未加载时会重新拉取）
                  handleSwitchScope((next || projectScope) as ProjectScope);
                }}
              >
                <ToggleGroupItem value="mine" disabled={projectsLoading && projectScope === 'mine'}>
                  我的项目
                </ToggleGroupItem>
                <ToggleGroupItem value="all" disabled={projectsLoading && projectScope === 'all'}>
                  全部项目
                </ToggleGroupItem>
              </ToggleGroup>
            )}
            {canCreateProject && (
              <Button type="button" variant="primary" onClick={openCreateBar}>
                <Plus />
                <span>新建项目</span>
              </Button>
            )}
          </>
        }
      />

      {/* 2. AI 模型未配置引导 */}
      {llmReady === false && !llmGuideDismissed && (
        <Alert variant="warning">
          <Sparkles />
          <AlertDescription>
            {canManageLlm
              ? '还差一步即可启用 AI 编标：当前尚未配置对话模型，填入 1 个 AI 平台的密钥即可开始自动解读与撰写标书。'
              : '当前尚未配置对话模型，暂时无法使用 AI 解读与撰写标书，请联系管理员完成配置。'}
          </AlertDescription>
          {canManageLlm && (
            <AlertAction>
              <Button type="button" variant="primary" size="sm" onClick={() => navigate('/settings?tab=llm')}>
                <Settings />
                <span>前往配置 AI 模型</span>
                <ArrowRight />
              </Button>
            </AlertAction>
          )}
          <AlertClose onClick={() => setLlmGuideDismissed(true)} aria-label="暂时收起模型配置提示" tooltip="暂时收起" />
        </Alert>
      )}

      {/* 3. 当前项目 */}
      {currentProject && (
        <Card asChild className="relative gap-3 overflow-hidden px-4 md:gap-4 md:px-5">
          <section aria-label="当前项目">
            <span
              aria-hidden="true"
              className={cn('absolute inset-y-0 left-0 w-0.75', toneSolidBg[activeStepMeta.tone])}
            />

            <div className="flex flex-wrap items-stretch justify-between gap-3 md:items-center md:gap-4">
              <div className="min-w-0 flex-[1_1_260px]">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {formatRecentActivity(currentProject.updated_at || currentProject.created_at) && (
                    <span>
                      最近更新 {formatRecentActivity(currentProject.updated_at || currentProject.created_at)}
                    </span>
                  )}
                  {formatCreatedDate(currentProject.created_at) && (
                    <>
                      <span aria-hidden="true" className="max-md:hidden">
                        ·
                      </span>
                      <span className="max-md:hidden">创建于 {formatCreatedDate(currentProject.created_at)}</span>
                    </>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg leading-snug font-bold break-words text-foreground">{currentProject.name}</h3>
                  {(() => {
                    const st = getProjectDisplayStatus(currentProject);
                    return (
                      <Badge variant={st.tone}>
                        <BadgeDot color={st.dotColor} />
                        {st.label}
                      </Badge>
                    );
                  })()}
                  {currentProjectOwnerBadge && (
                    <Badge
                      variant={currentProjectOwnerBadge.isOther ? 'primary' : 'neutral'}
                      size="sm"
                      title={currentProjectOwnerBadge.label}
                    >
                      <User />
                      <span className="truncate">{currentProjectOwnerBadge.label}</span>
                    </Badge>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 max-md:w-full">
                {isCurrentArchived && canUpdateProject && (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={restoringId === currentProject.id}
                    onClick={() => void handleRestoreArchivedProject(currentProject.id)}
                  >
                    <RotateCcw className="size-3.5" />
                    <span>{restoringId === currentProject.id ? '恢复中...' : '恢复项目'}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => navigate(isCurrentDone ? '/export' : currentWorkflow.recommendedPath)}
                  className="max-md:flex-1"
                >
                  <span>
                    {isCurrentDone
                      ? '查看导出结果'
                      : currentWorkflow.recommendedPath === '/generate' &&
                          currentProject.workflow &&
                          currentProject.workflow.total_chapters > 0
                        ? `继续编写章节 (${currentProject.workflow.generated_chapters}/${currentProject.workflow.total_chapters} 章)`
                        : `继续推进（${activeStepMeta.label}）`}
                  </span>
                  <ArrowRight className="size-3.5" />
                </Button>
              </div>
            </div>

            {currentProjectPrimaryTask &&
              (() => {
                const taskMeta = getDashboardTaskMeta(currentProjectPrimaryTask, currentWorkflow.recommendedPath);
                const pct = formatTaskPercent(currentProjectPrimaryTask.progress);
                const stageText = (currentProjectPrimaryTask.progress_message || '').trim() || taskMeta.fallbackLabel;
                return (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => navigate(taskMeta.route)}
                    title={`${stageText}${pct > 0 ? ` · ${pct}%` : ''}`}
                    className={cn(
                      'h-auto w-full flex-col items-stretch gap-1.5 rounded-md border px-3 py-2.5 text-left font-normal whitespace-normal',
                      TASK_PILL_CLASS[taskMeta.tone],
                    )}
                  >
                    <span className="flex w-full items-center justify-between gap-2.5">
                      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-xs font-semibold">
                        <Spinner aria-hidden="true" className="size-3.5" />
                        <span className="truncate">
                          {stageText} · {pct > 0 ? `${pct}%` : '执行中'}
                        </span>
                        {currentProjectTasks.length > 1 && (
                          <span className="shrink-0 rounded-full border border-current/20 bg-card px-1.5 py-px text-2xs">
                            +{currentProjectTasks.length - 1}
                          </span>
                        )}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-semibold">
                        <span>查看实时进度</span>
                        <ArrowRight className="size-3" />
                      </span>
                    </span>
                    <Progress aria-hidden="true" value={pct > 0 ? pct : null} tone={taskMeta.tone} size="xs" />
                  </Button>
                );
              })()}

            {/* 三步流程条 */}
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3 md:gap-2.5">
              {pipelineSteps.map((step, idx) => {
                const stepAccess = currentWorkflow.steps[idx];
                const isCompleted = stepAccess.completed;
                const isLocked = !stepAccess.unlocked;
                const isActive = !isLocked && currentWorkflow.recommendedPath === step.path && currentStep < 3;

                return (
                  <Tooltip
                    key={step.path}
                    display="block"
                    disabled={!isLocked}
                    content={isLocked ? stepAccess.disabledReason : ''}
                  >
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={isLocked}
                      onClick={() => {
                        if (!isLocked) navigate(step.path);
                      }}
                      className={cn(
                        'h-auto w-full justify-start gap-2.5 rounded-md border px-3 py-2.5 text-left font-normal whitespace-normal',
                        isActive
                          ? STEP_ACTIVE_CLASS[step.tone]
                          : 'border-border bg-muted/50 hover:not-disabled:border-input hover:not-disabled:bg-muted/50',
                      )}
                    >
                      <span
                        className={cn(
                          'inline-flex size-6.5 shrink-0 items-center justify-center rounded-full border-[1.5px] text-xs font-bold',
                          isCompleted || isActive
                            ? cn(STEP_DOT_BORDER_CLASS[step.tone], toneSolidBg[step.tone], 'text-primary-foreground')
                            : 'border-input bg-card text-muted-foreground',
                        )}
                      >
                        {isCompleted ? <Check className="size-3.5" strokeWidth={2.6} /> : idx + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            'block text-sm leading-tight',
                            isActive || isCompleted ? 'font-semibold' : 'font-medium',
                            isLocked ? 'text-muted-foreground' : isActive ? 'text-foreground' : 'text-body',
                          )}
                        >
                          {step.label}
                        </span>
                        <span
                          className={cn(
                            'mt-px block text-xs',
                            isLocked
                              ? 'text-muted-foreground'
                              : isActive
                                ? toneTextStrong[step.tone]
                                : isCompleted
                                  ? 'text-success-strong'
                                  : 'text-muted-foreground',
                          )}
                        >
                          {isActive && stepAccess.statusLabel === '待开始' ? '当前阶段' : stepAccess.statusLabel}
                        </span>
                      </span>
                      {isLocked ? (
                        <Lock className="size-3.5 text-muted-foreground" />
                      ) : (
                        <ArrowRight
                          className={cn('size-3.5', isActive ? toneText[step.tone] : 'text-muted-foreground/50')}
                        />
                      )}
                    </Button>
                  </Tooltip>
                );
              })}
            </div>
          </section>
        </Card>
      )}

      {/* 4. 空工作台时保留简明快捷入口（已有项目时左侧主导航已完整覆盖）；加载中或加载失败时不显示，避免闪现 */}
      {projectsLoaded && !projectsLoading && !projectsError && projects.length === 0 && (
        <Card asChild size="sm">
          <section aria-label="快捷入口">
            <CardContent className="flex flex-wrap items-center gap-2">
              <span className="mr-1 text-xs font-semibold text-muted-foreground">快捷入口</span>
              {quickActions.map((action) => (
                <Tooltip key={action.path} content={action.desc}>
                  <Button
                    type="button"
                    variant="chip"
                    onClick={() => navigate(action.path)}
                    className="gap-2 px-3"
                  >
                    <IconTile tone={action.tone} size="xs">
                      <action.icon />
                    </IconTile>
                    <span>{action.label}</span>
                  </Button>
                </Tooltip>
              ))}
            </CardContent>
          </section>
        </Card>
      )}

      {/* 5. 项目列表 */}
      <Card asChild>
        <section aria-label="项目列表">
          <CardContent className="flex flex-col gap-4">
            <SectionHeader
              icon={<FolderOpen />}
              title="项目列表"
              titleExtra={
                <ToggleGroup
                  type="single"
                  variant="segmented"
                  size="sm"
                  rovingFocus={false}
                  aria-label="项目状态筛选"
                  value={statusFilter}
                  onValueChange={(next) => {
                    // 再次点击已选中项时 Radix 会给出空值，筛选始终保持一个取值
                    if (next) setStatusFilter(next as StatusFilter);
                  }}
                >
                  {kpiCards.map((stat) => {
                    const shortLabel = stat.key === 'all' ? '全部' : stat.label;
                    return (
                      <Tooltip key={stat.key} content={stat.hint} wrapperClassName="shrink-0">
                        <ToggleGroupItem value={stat.key}>
                          <span>{shortLabel}</span>
                          <TabsCount>{stat.value}</TabsCount>
                        </ToggleGroupItem>
                      </Tooltip>
                    );
                  })}
                </ToggleGroup>
              }
              actionsClassName="max-md:w-full"
              actions={
                <InputGroup size="sm" className="md:w-57.5">
                  <InputGroupAddon>
                    <Search />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={projectScope === 'all' ? '搜索项目名称或负责人...' : '搜索项目名称...'}
                  />
                  {searchQuery && (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setSearchQuery('')}>
                        <X />
                      </InputGroupButton>
                    </InputGroupAddon>
                  )}
                </InputGroup>
              }
            />

            {/* 行内新建项目 */}
            {showCreate && (
              <div className="rounded-lg border border-primary-border bg-primary-soft px-3.5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="text"
                    size="sm"
                    value={newProjectName}
                    onChange={(e) => setNewProjectName(e.target.value)}
                    placeholder="输入项目名称..."
                    className="flex-[1_1_240px]"
                    onKeyDown={(e) => {
                      // 中文输入法选词时的回车只用于上屏，不触发创建
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateProject();
                      } else if (e.key === 'Escape') {
                        closeCreateBar();
                      }
                    }}
                    autoFocus
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() => void handleCreateProject()}
                    disabled={!newProjectName.trim() || creating}
                  >
                    {creating ? '创建中...' : '确认创建'}
                  </Button>
                  <Button type="button" variant="secondary" size="sm" onClick={closeCreateBar}>
                    取消
                  </Button>
                </div>
                {createError && <div className="mt-1.5 text-xs text-destructive">{createError}</div>}
              </div>
            )}

            {projectsError && projects.length > 0 && (
              <Alert variant="danger">
                <AlertCircle />
                <AlertDescription>刷新项目列表失败：{projectsError}</AlertDescription>
                <AlertAction>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadProjects()}
                    disabled={projectsLoading}
                  >
                    <RefreshCw />
                    <span>重新加载</span>
                  </Button>
                </AlertAction>
              </Alert>
            )}

            {actionError && (
              <Alert variant="danger">
                <AlertCircle />
                <AlertDescription>{actionError}</AlertDescription>
                <AlertAction>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setActionError('')}
                  >
                    关闭
                  </Button>
                </AlertAction>
              </Alert>
            )}

            {/* 列表主体 */}
            {projects.length === 0 && projectsError && !projectsLoading ? (
              <Empty size="lg">
                <EmptyHeader>
                  <EmptyMedia variant="icon" tone="danger">
                    <AlertCircle />
                  </EmptyMedia>
                  <EmptyTitle>项目列表加载失败</EmptyTitle>
                  <EmptyDescription className="max-w-115">{projectsError}</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button type="button" variant="primary" onClick={() => void loadProjects()} disabled={projectsLoading}>
                    <RefreshCw className="size-3.5" />
                    <span>重新加载</span>
                  </Button>
                </EmptyContent>
              </Empty>
            ) : projects.length === 0 && (!projectsLoaded || projectsLoading) ? (
              <Empty size="lg" className="gap-2.5">
                <Spinner aria-hidden="true" className="size-6 text-primary" />
                <p className="text-sm text-muted-foreground">加载项目列表中...</p>
              </Empty>
            ) : projects.length === 0 && !showCreate ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon" tone="primary">
                    <FolderOpen />
                  </EmptyMedia>
                  <EmptyTitle>
                    {canSwitchScope && projectScope === 'all' ? '团队还没有投标项目' : '还没有投标项目'}
                  </EmptyTitle>
                  <EmptyDescription>新建项目后即可上传招标文件开始编标</EmptyDescription>
                </EmptyHeader>
                {canCreateProject && (
                  <EmptyContent>
                    <Button type="button" variant="secondary" onClick={openCreateBar}>
                      <Plus />
                      <span>创建第一个项目</span>
                    </Button>
                  </EmptyContent>
                )}
              </Empty>
            ) : filteredProjects.length === 0 ? (
              <Empty className="gap-3">
                <EmptyDescription>无匹配项目</EmptyDescription>
                <EmptyContent>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearchQuery('');
                      setStatusFilter('all');
                    }}
                  >
                    重置搜索与筛选
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              <ItemGroup>
                {filteredProjects.map((project) => {
                  const st = getProjectDisplayStatus(project);
                  const pWorkflow = getProjectWorkflowState(project);
                  const pStep = pWorkflow.currentStageIndex;
                  const isActive = project.id === currentProjectId;
                  const stepIdx = Math.min(pStep, 2);
                  const StepIcon = pipelineSteps[stepIdx].icon;
                  const stepTone = pipelineSteps[stepIdx].tone;
                  const createdDate = formatCreatedDate(project.created_at);
                  const recentActivity = formatRecentActivity(project.updated_at);
                  const isArchived = project.status === 'archived';
                  const ownerBadge = getProjectOwnerBadge(project, user?.id, projectScope, authRequired);
                  const isConfirmingDelete = canDeleteProject && confirmDeleteId === project.id;
                  const isDeleting = deletingId === project.id;
                  const isArchiving = archivingId === project.id;
                  const isRestoring = restoringId === project.id;
                  const projTasks = activeTasksByProject.get(project.id) || [];
                  const primaryTask = pickPrimaryTask(projTasks);
                  const taskMeta = primaryTask ? getDashboardTaskMeta(primaryTask, pWorkflow.recommendedPath) : null;
                  const taskPct = primaryTask ? formatTaskPercent(primaryTask.progress) : 0;
                  const taskStageText =
                    primaryTask && taskMeta
                      ? (primaryTask.progress_message || '').trim() || taskMeta.fallbackLabel
                      : '';

                  return (
                    <Item
                      key={project.id}
                      variant="outline"
                      data-active={isActive || undefined}
                      className="justify-between"
                    >
                      {/* 左：项目标识 */}
                      <div className="flex min-w-0 flex-[1_1_260px] items-center gap-3">
                        <IconTile tone={isActive ? 'primary' : stepTone} solid={isActive} size="lg">
                          {isActive ? <FolderOpen /> : <StepIcon />}
                        </IconTile>

                        <ItemContent>
                          <ItemTitle className="flex-wrap">
                            {/* 整行点击 = 选为当前项目（ItemButton 的点击区域撑满整行） */}
                            <ItemButton
                              aria-current={isActive ? 'true' : undefined}
                              onClick={() => setCurrentProject(project.id)}
                              title={project.name}
                              className="break-words md:truncate"
                            >
                              {project.name}
                            </ItemButton>
                            {isActive && (
                              <Badge variant="primary" size="sm">
                                当前项目
                              </Badge>
                            )}
                            {ownerBadge && (
                              <Badge
                                variant={ownerBadge.isOther ? 'primary' : 'neutral'}
                                size="sm"
                                title={ownerBadge.label}
                                className={ownerBadge.isOther ? 'text-primary-strong' : undefined}
                              >
                                <User className="size-2.5" />
                                <span className="truncate">{ownerBadge.label}</span>
                              </Badge>
                            )}
                          </ItemTitle>
                          {/* 阶段只由右侧状态徽标表达一次，这里只留时间 */}
                          {(recentActivity || createdDate) && (
                            <ItemDescription>
                              {recentActivity ? `更新于 ${recentActivity}` : `创建于 ${createdDate}`}
                            </ItemDescription>
                          )}
                          {primaryTask && taskMeta && (
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                setCurrentProject(project.id);
                                navigate(taskMeta.route);
                              }}
                              title={`${taskStageText}${taskPct > 0 ? ` · ${taskPct}%` : ''}`}
                              className={cn(
                                'mt-1.5 h-auto w-full max-w-105 flex-col items-stretch gap-1.5 rounded-md border px-2.5 py-1.5 text-left font-normal whitespace-normal',
                                TASK_PILL_CLASS[taskMeta.tone],
                              )}
                            >
                              <span className="flex w-full items-center justify-between gap-2">
                                <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-2xs font-semibold">
                                  <Spinner aria-hidden="true" className="size-3" />
                                  <span className="truncate">
                                    {taskStageText} · {taskPct > 0 ? `${taskPct}%` : '执行中'}
                                  </span>
                                  {projTasks.length > 1 && (
                                    <span className="shrink-0 rounded-full border border-current/20 bg-card px-1 text-2xs">
                                      +{projTasks.length - 1}
                                    </span>
                                  )}
                                </span>
                                <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-semibold">
                                  <span>前往</span>
                                  <ArrowRight className="size-3" />
                                </span>
                              </span>
                              <Progress
                                aria-hidden="true"
                                value={taskPct > 0 ? taskPct : null}
                                tone={taskMeta.tone}
                                size="xs"
                              />
                            </Button>
                          )}
                        </ItemContent>
                      </div>

                      {/* 右：状态徽标 + 操作。手机端整组换到下方并加分隔线：徽标靠左、按钮组靠右；
                          按钮组不拆行，放不下时整组换到徽标下一行，不会只剩一个图标单独成行 */}
                      <ItemActions className="shrink-0 max-md:basis-full max-md:justify-between max-md:border-t max-md:border-muted max-md:pt-2">
                        <Badge variant={st.tone}>
                          <BadgeDot color={st.dotColor} />
                          {st.label}
                        </Badge>

                        <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-2">
                          {isConfirmingDelete ? (
                            <>
                              <Button
                                type="button"
                                variant="destructive"
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteProject(project.id);
                                }}
                                disabled={isDeleting}
                              >
                                {isDeleting ? '删除中...' : '确认删除'}
                              </Button>
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDeleteId(null);
                                }}
                                disabled={isDeleting}
                              >
                                取消
                              </Button>
                            </>
                          ) : (
                            <>
                              {isArchived && canUpdateProject && (
                                <Tooltip content="恢复归档项目为正常推进状态">
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="sm"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleRestoreArchivedProject(project.id);
                                    }}
                                    disabled={Boolean(restoringId) || Boolean(archivingId) || Boolean(deletingId)}
                                  >
                                    <RotateCcw className="size-3" />
                                    <span>{isRestoring ? '恢复中...' : '恢复'}</span>
                                  </Button>
                                </Tooltip>
                              )}

                              {!isArchived && canUpdateProject && (
                                <Tooltip content="归档项目（移入「完成/归档」，随时可恢复）">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleArchiveProject(project.id);
                                    }}
                                    disabled={Boolean(archivingId) || Boolean(restoringId) || Boolean(deletingId)}
                                  >
                                    <Archive className="size-3.5" />
                                    <span>{isArchiving ? '归档中...' : '归档'}</span>
                                  </Button>
                                </Tooltip>
                              )}

                              <Button
                                type="button"
                                variant={isActive ? 'soft' : 'secondary'}
                                size="sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setCurrentProject(project.id);
                                  navigate(pWorkflow.recommendedPath);
                                }}
                              >
                                <span>{isActive ? '继续' : '进入'}</span>
                                <ArrowRight className="size-3.5" />
                              </Button>

                              {canDeleteProject && (
                                <Tooltip content="删除项目">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={`删除项目 ${project.name}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setActionError('');
                                      setConfirmDeleteId(project.id);
                                    }}
                                    disabled={Boolean(deletingId)}
                                  >
                                    <Trash2 />
                                  </Button>
                                </Tooltip>
                              )}
                            </>
                          )}
                        </div>
                      </ItemActions>
                    </Item>
                  );
                })}
              </ItemGroup>
            )}
          </CardContent>
        </section>
      </Card>
    </PageContainer>
  );
}
