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
  Loader2,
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
import { useResponsive } from '../hooks/useResponsive';
import { hasPermission } from '../utils/permissions';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';

type StatusFilter = 'all' | 'in_progress' | 'pending' | 'completed';

interface DashboardTaskVisualMeta {
  route: string;
  color: string;
  bg: string;
  fallbackLabel: string;
}

const DASHBOARD_TASK_TYPE_META: Record<string, DashboardTaskVisualMeta> = {
  tender_parse: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '招标文件解析中' },
  tender_interpret: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '全量AI解读中' },
  interpret_key_points: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '重点条款提炼中' },
  interpret_scoring_matrix: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '评分细则提取中' },
  interpret_risk_alert: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '深度风险扫描中' },
  mandatory_extract: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '实质性条款扫描中' },

  outline_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '标书目录生成中' },
  structure_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '套用章节模板中' },
  multi_agent_pipeline: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '全流程自动生成中' },
  agent_pipeline: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '全流程自动生成中' },
  agent_pipeline_resume: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '继续全流程自动生成中' },
  batch_chapter_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '批量撰写章节中' },
  chapter_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '章节正文撰写中' },
  chapter_expand: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '章节扩写润色中' },
  chapter_image_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '章节AI配图生成中' },

  full_check: { route: '/check?mode=project', color: '#d97706', bg: '#fffbeb', fallbackLabel: '全面合规审查中' },
  upload_full_check: { route: '/check?mode=project', color: '#d97706', bg: '#fffbeb', fallbackLabel: '标书全面审查中' },
  single_check: { route: '/check?mode=project', color: '#d97706', bg: '#fffbeb', fallbackLabel: '单项合规审查中' },
  upload_single_check: { route: '/check?mode=project', color: '#d97706', bg: '#fffbeb', fallbackLabel: '单项合规审查中' },
  selfcheck_rerun: { route: '/check?mode=project', color: '#d97706', bg: '#fffbeb', fallbackLabel: '废标自查补跑中' },

  project_format_check: { route: '/export', color: '#0f766e', bg: '#f0fdfa', fallbackLabel: '版式合规预检中' },
  project_export: { route: '/export', color: '#0f766e', bg: '#f0fdfa', fallbackLabel: '标书文件导出中' },

  news_crawl: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '商机资讯采集中' },
  news_ai_pick: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: 'AI筛选商机中' },
  news_task_run: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '监控任务采集中' },
  news_semantic_filter: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: 'AI筛选高匹配商机中' },
  news_refresh_hot: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '刷新今日热点商机中' },
  news_to_project: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '商机一键立项中' },
};

const DEFAULT_TASK_VISUAL_META: DashboardTaskVisualMeta = {
  route: '/interpret',
  color: '#2563eb',
  bg: '#eff6ff',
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

const pipelineSteps = [
  {
    path: '/interpret',
    icon: FileSearch,
    label: '招标解读',
    shortLabel: '解读',
    color: '#2563eb',
    bg: '#eff6ff',
    desc: '上传招标文件，提取实质要求与评分点',
    input: '招标文件 (PDF/DOCX/TXT)',
    output: '15维度解读报告、★▲实质性要求清单、评分矩阵、风险预警',
    rules: [
      '支持自动解析表格与章节结构',
      '自动提取 ★/▲ 实质性条款与废标红线',
      '评分细则结构化映射，驱动后续大纲与撰写',
    ],
  },
  {
    path: '/generate',
    icon: PenTool,
    label: '投标生成',
    shortLabel: '生成',
    color: '#059669',
    bg: '#ecfdf5',
    desc: '大纲编排覆盖诊断，AI撰写与改写正文',
    input: '解读结果 + 章节补充素材 + 企业知识库',
    output: '结构化标书大纲、各章节投标正文、AI配图',
    rules: [
      '大纲支持拖拽编排、结构模板套用与评分覆盖诊断',
      '各章节支持补充素材、在线精修与按修改建议重写',
      '支持单章流式撰写与批量一键生成',
    ],
  },
  {
    path: '/export',
    icon: Download,
    label: '标书导出',
    shortLabel: '导出',
    color: '#0f766e',
    bg: '#f0fdfa',
    desc: '章节进度汇总，套用模板导出Word/PDF',
    input: '已生成的项目章节正文 + 排版样式模板',
    output: '规范排版 Word (.docx)、带书签 PDF、ZIP 打包文件',
    rules: [
      '自动汇总章节完成度与累计正文字数',
      '自动生成标题目录、跨页表头、页码与嵌入配图',
      '正式导出前可随时联动「标书合规审查」执行体检',
    ],
  },
];

const quickActions = [
  { path: '/interpret', icon: FileSearch, label: '开始招标解读', desc: '上传招标文件并解析要点', color: '#2563eb', bg: '#eff6ff' },
  { path: '/check?mode=upload', icon: ShieldAlert, label: '本地标书合规审查', desc: '上传本地招/投标文件做合规对比', color: '#d97706', bg: '#fffbeb' },
  { path: '/format?tab=format', icon: Wand2, label: '本地Word一键排版', desc: '上传本地 Word 套用规范标书版式', color: '#475569', bg: '#f1f5f9' },
  { path: '/news', icon: Newspaper, label: '浏览今日商机', desc: '查看最新招投标热点资讯', color: '#059669', bg: '#ecfdf5' },
];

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
  const { isMobile } = useResponsive();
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
    accentClass: string;
    iconColor: string;
    iconBg: string;
    hint: string;
  }> = [
    {
      key: 'all',
      icon: FolderOpen,
      label: '全部项目',
      value: totalProjects,
      accentClass: 'bm-kpi-accent-primary',
      iconColor: '#2563eb',
      iconBg: '#eff6ff',
      hint: '全部投标项目',
    },
    {
      key: 'in_progress',
      icon: Activity,
      label: '进行中',
      value: inProgressProjects,
      accentClass: 'bm-kpi-accent-success',
      iconColor: '#059669',
      iconBg: '#ecfdf5',
      hint: '解读 / 生成 / 导出阶段',
    },
    {
      key: 'pending',
      icon: Clock,
      label: '待启动',
      value: pendingProjects,
      accentClass: 'bm-kpi-accent-warning',
      iconColor: '#d97706',
      iconBg: '#fffbeb',
      hint: '尚未上传招标文件',
    },
    {
      key: 'completed',
      icon: CheckCircle2,
      label: '已完成',
      value: completedProjects,
      accentClass: 'bm-kpi-accent-neutral',
      iconColor: '#475569',
      iconBg: '#f1f5f9',
      hint: '已完结或已归档',
    },
  ];

  return (
    <div className="bm-page">
      {/* 1. Compact Page Header */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <h2 className="bm-page-title">工作台</h2>
          <p className="bm-page-subtitle">
            管理投标项目与实时进度
          </p>
        </div>
        <div className="bm-page-header-actions" style={{ gap: '10px', flexWrap: 'wrap' }}>
          {canSwitchScope && (
            <div
              className="bm-segmented"
              role="tablist"
              aria-label="项目视角切换"
            >
              <button
                type="button"
                role="tab"
                aria-selected={projectScope === 'mine'}
                disabled={projectsLoading && projectScope === 'mine'}
                onClick={() => handleSwitchScope('mine')}
                className={`bm-segmented-item${projectScope === 'mine' ? ' is-active' : ''}`}
                style={{ height: '30px', padding: '0 12px', fontSize: '12.5px' }}
              >
                我的项目
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={projectScope === 'all'}
                disabled={projectsLoading && projectScope === 'all'}
                onClick={() => handleSwitchScope('all')}
                className={`bm-segmented-item${projectScope === 'all' ? ' is-active' : ''}`}
                style={{ height: '30px', padding: '0 12px', fontSize: '12.5px' }}
              >
                全部项目
              </button>
            </div>
          )}
          {canCreateProject && (
            <button
              type="button"
              onClick={() => {
                setShowCreate(true);
                setNewProjectName('');
                setCreateError('');
              }}
              className="bm-btn bm-btn-primary"
            >
              <Plus size={15} />
              <span>新建项目</span>
            </button>
          )}
        </div>
      </div>

      {/* 2. Top-Pinned Focused Current Project Card */}
      <PageHelpGuide moduleKey="dashboard" />

      {llmReady === false && !llmGuideDismissed && (
        <div
          className="bm-callout bm-callout-warning"
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 280px' }}>
            <Sparkles size={16} style={{ flexShrink: 0 }} />
            <span>
              {canManageLlm
                ? '还差一步即可启用 AI 编标：当前尚未配置对话模型，填入 1 个 AI 平台的密钥即可开始自动解读与撰写标书。'
                : '当前尚未配置对话模型，暂时无法使用 AI 解读与撰写标书，请联系管理员完成配置。'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            {canManageLlm && (
              <button
                type="button"
                onClick={() => navigate('/settings?tab=llm')}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Settings size={13} />
                <span>前往配置 AI 模型</span>
                <ArrowRight size={13} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setLlmGuideDismissed(true)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="暂时收起"
              aria-label="暂时收起模型配置提示"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {currentProject && (
        <section
          aria-label="继续上次项目"
          className="bm-card"
          style={{
            position: 'relative',
            overflow: 'hidden',
            padding: isMobile ? '14px 15px' : '18px 22px',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              bottom: 0,
              width: '3px',
              background: activeStepMeta.color,
            }}
          />

          <div
            style={{
              display: 'flex',
              alignItems: isMobile ? 'stretch' : 'center',
              justifyContent: 'space-between',
              gap: isMobile ? '12px' : '16px',
              flexWrap: 'wrap',
              marginBottom: isMobile ? '12px' : '16px',
            }}
          >
            <div style={{ minWidth: 0, flex: '1 1 260px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '7px',
                  flexWrap: 'wrap',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                  marginBottom: '4px',
                }}
              >
                <span
                  style={{
                    fontWeight: 600,
                    color: 'var(--color-primary)',
                    background: 'var(--color-primary-light)',
                    border: '1px solid var(--color-primary-border)',
                    borderRadius: '999px',
                    padding: '1px 8px',
                    fontSize: '11.5px',
                  }}
                >
                  {isCurrentArchived
                    ? '已归档项目'
                    : isCurrentCompleted
                      ? '已完结项目'
                      : '继续上次项目'}
                </span>
                {formatRecentActivity(currentProject.updated_at || currentProject.created_at) && (
                  <span>
                    最近更新 {formatRecentActivity(currentProject.updated_at || currentProject.created_at)}
                  </span>
                )}
                {!isMobile && formatCreatedDate(currentProject.created_at) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>创建于 {formatCreatedDate(currentProject.created_at)}</span>
                  </>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3
                  style={{
                    fontSize: isMobile ? '15.5px' : '16px',
                    fontWeight: 700,
                    color: 'var(--color-text)',
                    margin: 0,
                    lineHeight: 1.35,
                    wordBreak: 'break-word',
                  }}
                >
                  {currentProject.name}
                </h3>
                {(() => {
                  const st = getProjectDisplayStatus(currentProject);
                  return (
                    <span className={`bm-badge bm-badge-${st.tone}`}>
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
                  );
                })()}
                {currentProjectOwnerBadge && (
                  <span
                    className={`bm-badge ${currentProjectOwnerBadge.isOther ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                    style={{ height: '21px', fontSize: '11.5px', gap: '4px' }}
                    title={currentProjectOwnerBadge.label}
                  >
                    <User size={11} />
                    <span className="bm-badge-text">{currentProjectOwnerBadge.label}</span>
                  </span>
                )}
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                width: isMobile ? '100%' : undefined,
              }}
            >
              {isCurrentArchived && canUpdateProject && (
                <button
                  type="button"
                  disabled={restoringId === currentProject.id}
                  onClick={() => void handleRestoreArchivedProject(currentProject.id)}
                  className="bm-btn bm-btn-secondary"
                  style={isMobile ? { flex: '0 0 auto' } : undefined}
                >
                  <RotateCcw size={14} />
                  <span>{restoringId === currentProject.id ? '恢复中...' : '恢复项目'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  navigate(isCurrentDone ? '/export' : currentWorkflow.recommendedPath)
                }
                className="bm-btn bm-btn-primary"
                style={isMobile ? { flex: 1, justifyContent: 'center' } : undefined}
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
                <ArrowRight size={14} />
              </button>
            </div>
          </div>

          {currentProjectPrimaryTask &&
            (() => {
              const taskMeta = getDashboardTaskMeta(currentProjectPrimaryTask, currentWorkflow.recommendedPath);
              const pct = formatTaskPercent(currentProjectPrimaryTask.progress);
              const stageText =
                (currentProjectPrimaryTask.progress_message || '').trim() || taskMeta.fallbackLabel;
              return (
                <button
                  type="button"
                  onClick={() => navigate(taskMeta.route)}
                  title={`${stageText}${pct > 0 ? ` · ${pct}%` : ''}`}
                  style={{
                    width: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    padding: '9px 12px',
                    marginBottom: '14px',
                    borderRadius: '8px',
                    background: taskMeta.bg,
                    border: `1px solid ${taskMeta.color}38`,
                    cursor: 'pointer',
                    textAlign: 'left',
                    transition: 'all var(--transition-fast)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      width: '100%',
                    }}
                  >
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        minWidth: 0,
                        flex: 1,
                        fontSize: '12px',
                        fontWeight: 600,
                        color: taskMeta.color,
                      }}
                    >
                      <Loader2 size={13} className="animate-spin" style={{ flexShrink: 0 }} />
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {stageText} · {pct > 0 ? `${pct}%` : '执行中'}
                      </span>
                      {currentProjectTasks.length > 1 && (
                        <span
                          style={{
                            fontSize: '11px',
                            padding: '1px 5px',
                            borderRadius: '999px',
                            background: '#ffffff',
                            border: `1px solid ${taskMeta.color}30`,
                            flexShrink: 0,
                          }}
                        >
                          +{currentProjectTasks.length - 1}
                        </span>
                      )}
                    </div>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                        fontSize: '11.5px',
                        fontWeight: 600,
                        color: taskMeta.color,
                        flexShrink: 0,
                      }}
                    >
                      <span>查看实时进度</span>
                      <ArrowRight size={12} />
                    </span>
                  </div>
                  <div
                    style={{
                      width: '100%',
                      height: '4px',
                      borderRadius: '999px',
                      background: `${taskMeta.color}20`,
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${pct > 0 ? pct : 12}%`,
                        height: '100%',
                        borderRadius: '999px',
                        background: taskMeta.color,
                        transition: 'width 300ms ease',
                      }}
                    />
                  </div>
                </button>
              );
            })()}

          {/* 3-Step Clean Horizontal Progress Strip */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'repeat(3, minmax(0, 1fr))',
              gap: isMobile ? '8px' : '10px',
            }}
          >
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
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => {
                      if (!isLocked) navigate(step.path);
                    }}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '9px',
                      border: isActive
                        ? `1px solid ${step.color}55`
                        : '1px solid var(--color-border)',
                      background: isActive ? step.bg : 'var(--color-surface-subtle)',
                      cursor: isLocked ? 'not-allowed' : 'pointer',
                      opacity: isLocked ? 0.56 : 1,
                      textAlign: 'left',
                      transition: 'all var(--transition-fast)',
                    }}
                  >
                    <span
                      style={{
                        width: '26px',
                        height: '26px',
                        borderRadius: '50%',
                        flexShrink: 0,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: isCompleted
                          ? step.color
                          : isActive
                            ? step.color
                            : 'var(--color-surface)',
                        border: isCompleted || isActive
                          ? `1.5px solid ${step.color}`
                          : '1.5px solid var(--color-border-strong)',
                        color: isCompleted || isActive ? '#ffffff' : 'var(--color-text-secondary)',
                        fontSize: '12px',
                        fontWeight: 700,
                      }}
                    >
                      {isCompleted ? <Check size={13} strokeWidth={2.6} /> : idx + 1}
                    </span>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontSize: '13px',
                          fontWeight: isActive || isCompleted ? 600 : 500,
                          color: isLocked
                            ? 'var(--color-text-muted)'
                            : isActive
                              ? 'var(--color-text)'
                              : 'var(--color-text-body)',
                          lineHeight: 1.3,
                        }}
                      >
                        {step.label}
                      </div>
                      <div
                        style={{
                          fontSize: '12px',
                          color: isLocked
                            ? 'var(--color-text-muted)'
                            : isActive
                              ? step.color
                              : isCompleted
                                ? 'var(--color-success)'
                                : 'var(--color-text-secondary)',
                          marginTop: '1px',
                        }}
                      >
                        {isActive && stepAccess.statusLabel === '待开始' ? '当前阶段' : stepAccess.statusLabel}
                      </div>
                    </div>
                    {isLocked ? (
                      <Lock size={13} color="var(--color-text-muted)" style={{ flexShrink: 0 }} />
                    ) : (
                      <ArrowRight
                        size={13}
                        color={isActive ? step.color : 'var(--color-border-strong)'}
                        style={{ flexShrink: 0 }}
                      />
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        </section>
      )}

      {/* 3. 空工作台时保留简明快捷入口（已有项目时左侧主导航已完整覆盖） */}
      {projects.length === 0 && (
        <section aria-label="快捷入口" className="bm-card bm-card-pad-sm">
          <div className="bm-toolbar">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span
                style={{
                  fontSize: '12px',
                  fontWeight: 600,
                  color: 'var(--color-text-secondary)',
                  marginRight: '4px',
                }}
              >
                快捷入口
              </span>
              {quickActions.map((action) => {
                const stepAccess = currentWorkflow.getStepByPath(action.path);
                const isLocked = Boolean(stepAccess && !stepAccess.unlocked);
                return (
                  <button
                    key={action.path}
                    type="button"
                    disabled={isLocked}
                    title={isLocked ? stepAccess?.disabledReason : action.desc}
                    onClick={() => {
                      if (!isLocked) navigate(action.path);
                    }}
                    className="bm-quick-chip"
                    style={isLocked ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                  >
                    <span
                      style={{
                        width: '22px',
                        height: '22px',
                        borderRadius: '6px',
                        background: isLocked ? 'var(--color-surface-muted)' : action.bg,
                        color: isLocked ? 'var(--color-text-muted)' : action.color,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {isLocked ? <Lock size={12} /> : <action.icon size={13} />}
                    </span>
                    <span>{action.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* 4. Core Project List Centerpiece */}
      <section aria-label="项目列表" className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '16px', flexWrap: 'wrap', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <FolderOpen size={16} color="var(--color-primary)" />
              <span>{canSwitchScope && projectScope === 'all' ? '全部项目' : '项目列表'}</span>
            </h3>
            <div
              className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
              role="tablist"
              aria-label="项目状态筛选"
              style={isMobile ? { maxWidth: '100%' } : { flexWrap: 'wrap' }}
            >
              {kpiCards.map((stat) => {
                const active = statusFilter === stat.key;
                const shortLabel = stat.key === 'all' ? '全部' : stat.label;
                return (
                  <button
                    key={stat.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    title={stat.hint}
                    onClick={() => setStatusFilter(stat.key)}
                    className={`bm-segmented-item${active ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 9px', fontSize: '12px' }}
                  >
                    <span>{shortLabel}</span>
                    <span className="bm-tab-count">{stat.value}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bm-filter-bar">
            <div className="bm-search-box" style={{ width: '230px' }}>
              <span className="bm-search-icon">
                <Search size={14} />
              </span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={projectScope === 'all' ? '搜索项目名称或负责人...' : '搜索项目名称...'}
                className="bm-input bm-input-sm"
                style={{ paddingRight: searchQuery ? '28px' : '10px' }}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                  style={{
                    position: 'absolute',
                    right: '6px',
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--color-text-muted)',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px',
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Inline Project Creation Bar */}
        {showCreate && (
          <div
            style={{
              padding: '12px 14px',
              marginBottom: '14px',
              borderRadius: '10px',
              background: 'var(--color-primary-light)',
              border: '1px solid var(--color-primary-border)',
            }}
          >
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                placeholder="输入项目名称..."
                className="bm-input bm-input-sm"
                style={{ flex: '1 1 240px', background: 'var(--color-surface)' }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreateProject();
                  } else if (e.key === 'Escape') {
                    setShowCreate(false);
                    setNewProjectName('');
                    setCreateError('');
                  }
                }}
                autoFocus
              />
              <button
                type="button"
                onClick={() => void handleCreateProject()}
                disabled={!newProjectName.trim() || creating}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                {creating ? '创建中...' : '确认创建'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCreate(false);
                  setNewProjectName('');
                  setCreateError('');
                }}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                取消
              </button>
            </div>
            {createError && (
              <div style={{ fontSize: '12px', color: 'var(--color-danger)', marginTop: '6px' }}>
                {createError}
              </div>
            )}
          </div>
        )}

        {projectsError && projects.length > 0 && (
          <div
            className="bm-callout bm-callout-danger"
            style={{
              marginBottom: '14px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
              <AlertCircle size={15} style={{ flexShrink: 0 }} />
              <span>刷新项目列表失败：{projectsError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadProjects()}
              disabled={projectsLoading}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              <RefreshCw size={13} />
              <span>重新加载</span>
            </button>
          </div>
        )}

        {actionError && (
          <div
            className="bm-callout bm-callout-danger"
            style={{
              marginBottom: '14px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 240px', minWidth: 0 }}>
              <AlertCircle size={15} style={{ flexShrink: 0 }} />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError('')}
              className="bm-btn bm-btn-ghost bm-btn-sm"
            >
              关闭
            </button>
          </div>
        )}

        {/* List Body */}
        {projects.length === 0 && projectsError && !projectsLoading ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '12px',
                background: 'var(--color-danger-light)',
                color: 'var(--color-danger)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '12px',
              }}
            >
              <AlertCircle size={20} />
            </div>
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '4px' }}>
              项目列表加载失败
            </div>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-text-secondary)',
                marginBottom: '16px',
                maxWidth: '460px',
              }}
            >
              {projectsError}
            </p>
            <button
              type="button"
              onClick={() => void loadProjects()}
              disabled={projectsLoading}
              className="bm-btn bm-btn-primary"
            >
              <RefreshCw size={14} />
              <span>重新加载</span>
            </button>
          </div>
        ) : projects.length === 0 && (!projectsLoaded || projectsLoading) ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <Loader2
              size={24}
              color="var(--color-primary)"
              style={{ animation: 'spin 1s linear infinite', marginBottom: '10px' }}
            />
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0 }}>
              加载项目列表中...
            </p>
          </div>
        ) : projects.length === 0 && !showCreate ? (
          <div className="bm-empty">
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '12px',
                background: 'var(--color-primary-light)',
                color: 'var(--color-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '12px',
              }}
            >
              <FolderOpen size={20} />
            </div>
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '4px' }}>
              {canSwitchScope && projectScope === 'all' ? '团队还没有投标项目' : '还没有投标项目'}
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
              新建项目后即可上传招标文件开始编标
            </p>
            {canCreateProject && (
              <button
                type="button"
                onClick={() => {
                  setShowCreate(true);
                  setNewProjectName('');
                  setCreateError('');
                }}
                className="bm-btn bm-btn-primary"
              >
                <Plus size={15} />
                <span>创建第一个项目</span>
              </button>
            )}
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="bm-empty" style={{ padding: '36px 20px' }}>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '12px' }}>
              无匹配项目
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setStatusFilter('all');
              }}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              重置搜索与筛选
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {filteredProjects.map((project) => {
              const st = getProjectDisplayStatus(project);
              const pWorkflow = getProjectWorkflowState(project);
              const pStep = pWorkflow.currentStageIndex;
              const isActive = project.id === currentProjectId;
              const stepIdx = Math.min(pStep, 2);
              const StepIcon = pipelineSteps[stepIdx].icon;
              const stepColor = pipelineSteps[stepIdx].color;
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
              const taskMeta = primaryTask
                ? getDashboardTaskMeta(primaryTask, pWorkflow.recommendedPath)
                : null;
              const taskPct = primaryTask ? formatTaskPercent(primaryTask.progress) : 0;
              const taskStageText =
                primaryTask && taskMeta
                  ? (primaryTask.progress_message || '').trim() || taskMeta.fallbackLabel
                  : '';

              return (
                <div
                  key={project.id}
                  onClick={() => setCurrentProject(project.id)}
                  className={`bm-project-row${isActive ? ' is-active' : ''}`}
                  style={
                    isMobile
                      ? {
                          flexDirection: 'column',
                          alignItems: 'stretch',
                          gap: '10px',
                          padding: '12px 13px',
                        }
                      : { flexWrap: 'wrap' }
                  }
                >
                  {/* Left: Project Identity */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      flex: isMobile ? '0 0 auto' : '1 1 260px',
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        width: '36px',
                        height: '36px',
                        borderRadius: '9px',
                        background: isActive ? 'var(--color-primary)' : pipelineSteps[stepIdx].bg,
                        color: isActive ? '#ffffff' : stepColor,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      {isActive ? <FolderOpen size={16} /> : <StepIcon size={16} />}
                    </div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '14px',
                            fontWeight: 600,
                            color: 'var(--color-text)',
                            ...(isMobile
                              ? { wordBreak: 'break-word' }
                              : {
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }),
                          }}
                          title={project.name}
                        >
                          {project.name}
                        </span>
                        {isActive && (
                          <span className="bm-badge bm-badge-primary" style={{ height: '20px', fontSize: '11px' }}>
                            当前项目
                          </span>
                        )}
                        {ownerBadge && (
                          <span
                            className={`bm-badge ${ownerBadge.isOther ? 'bm-badge-primary' : 'bm-badge-neutral'}`}
                            style={{
                              height: '20px',
                              fontSize: '11px',
                              gap: '4px',
                              background: ownerBadge.isOther ? '#eff6ff' : undefined,
                              color: ownerBadge.isOther ? '#1d4ed8' : undefined,
                              borderColor: ownerBadge.isOther ? '#bfdbfe' : undefined,
                            }}
                            title={ownerBadge.label}
                          >
                            <User size={10} />
                            <span className="bm-badge-text">{ownerBadge.label}</span>
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-muted)',
                          marginTop: '2px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>
                          {pStep >= 3
                            ? isArchived
                              ? '三步流程已完结 · 已归档'
                              : '三步流程已完结'
                            : isArchived
                              ? '项目已归档'
                              : `第 ${stepIdx + 1}/3 步 · ${pipelineSteps[stepIdx].label}`}
                        </span>
                        {(recentActivity || createdDate) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{recentActivity ? `更新于 ${recentActivity}` : createdDate}</span>
                          </>
                        )}
                      </div>
                      {primaryTask && taskMeta && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCurrentProject(project.id);
                            navigate(taskMeta.route);
                          }}
                          title={`${taskStageText}${taskPct > 0 ? ` · ${taskPct}%` : ''}`}
                          style={{
                            marginTop: '7px',
                            width: '100%',
                            maxWidth: '420px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '5px',
                            padding: '6px 9px',
                            borderRadius: '7px',
                            background: taskMeta.bg,
                            border: `1px solid ${taskMeta.color}36`,
                            cursor: 'pointer',
                            textAlign: 'left',
                            transition: 'all var(--transition-fast)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '8px',
                              width: '100%',
                            }}
                          >
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                minWidth: 0,
                                flex: 1,
                                fontSize: '11.5px',
                                fontWeight: 600,
                                color: taskMeta.color,
                              }}
                            >
                              <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0 }} />
                              <span
                                style={{
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {taskStageText} · {taskPct > 0 ? `${taskPct}%` : '执行中'}
                              </span>
                              {projTasks.length > 1 && (
                                <span
                                  style={{
                                    fontSize: '10.5px',
                                    padding: '0 4px',
                                    borderRadius: '999px',
                                    background: '#ffffff',
                                    border: `1px solid ${taskMeta.color}30`,
                                    flexShrink: 0,
                                  }}
                                >
                                  +{projTasks.length - 1}
                                </span>
                              )}
                            </span>
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '2px',
                                fontSize: '11px',
                                fontWeight: 600,
                                color: taskMeta.color,
                                flexShrink: 0,
                              }}
                            >
                              <span>前往</span>
                              <ArrowRight size={11} />
                            </span>
                          </div>
                          <div
                            style={{
                              width: '100%',
                              height: '4px',
                              borderRadius: '999px',
                              background: `${taskMeta.color}22`,
                              overflow: 'hidden',
                            }}
                          >
                            <div
                              style={{
                                width: `${taskPct > 0 ? taskPct : 12}%`,
                                height: '100%',
                                borderRadius: '999px',
                                background: taskMeta.color,
                                transition: 'width 300ms ease',
                              }}
                            />
                          </div>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Middle & Right: Clean 3-Step Mini Progress + Status Badge + Clear Action */}
                  <div
                    style={
                      isMobile
                        ? {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            flexWrap: 'wrap',
                            paddingTop: '8px',
                            borderTop: '1px solid var(--color-surface-muted)',
                          }
                        : {
                            display: 'contents',
                          }
                    }
                  >
                  {/* Middle: Clean 3-Step Mini Progress Indicator */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                      flexShrink: 0,
                    }}
                  >
                    {pipelineSteps.map((s, i) => {
                      const sAccess = pWorkflow.steps[i];
                      const done = sAccess.completed;
                      const current = !done && sAccess.unlocked && pWorkflow.recommendedPath === s.path;
                      return (
                        <div
                          key={s.path}
                          title={`${s.label}：${sAccess.statusLabel}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontSize: '12px',
                            color: done || current ? 'var(--color-text-body)' : 'var(--color-text-muted)',
                            fontWeight: current ? 600 : 400,
                          }}
                        >
                          <span
                            style={{
                              width: '7px',
                              height: '7px',
                              borderRadius: '50%',
                              background: done || current ? s.color : 'var(--color-border-strong)',
                              opacity: done || current ? 1 : 0.65,
                            }}
                          />
                          <span>{s.shortLabel}</span>
                        </div>
                      );
                    })}
                  </div>

                  {/* Right: Status Badge + Clear Action */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      flexShrink: 0,
                      flexWrap: 'wrap',
                      marginLeft: isMobile ? 'auto' : undefined,
                    }}
                  >
                    <span className={`bm-badge bm-badge-${st.tone}`}>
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

                    {isConfirmingDelete ? (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteProject(project.id);
                          }}
                          disabled={isDeleting}
                          className="bm-btn bm-btn-sm"
                          style={{
                            background: 'var(--color-danger)',
                            color: '#ffffff',
                            border: '1px solid var(--color-danger)',
                          }}
                        >
                          {isDeleting ? '删除中...' : '确认删除'}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                          }}
                          disabled={isDeleting}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        {isArchived && canUpdateProject && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRestoreArchivedProject(project.id);
                            }}
                            disabled={Boolean(restoringId) || Boolean(archivingId) || Boolean(deletingId)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            title="恢复归档项目为正常推进状态"
                          >
                            <RotateCcw size={12} />
                            <span>{isRestoring ? '恢复中...' : '恢复'}</span>
                          </button>
                        )}

                        {!isArchived && canUpdateProject && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleArchiveProject(project.id);
                            }}
                            disabled={Boolean(archivingId) || Boolean(restoringId) || Boolean(deletingId)}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                            style={{ color: 'var(--color-text-secondary)' }}
                            title="归档项目（移入已完成/已归档，随时可恢复）"
                          >
                            <Archive size={13} />
                            <span>{isArchiving ? '归档中...' : '归档'}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCurrentProject(project.id);
                            navigate(pWorkflow.recommendedPath);
                          }}
                          className={`bm-btn bm-btn-sm ${isActive ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                        >
                          <span>{isActive ? '继续' : '进入'}</span>
                          <ArrowRight size={13} />
                        </button>

                        {canDeleteProject && (
                          <button
                            type="button"
                            aria-label={`删除项目 ${project.name}`}
                            title="删除项目"
                            onClick={(e) => {
                              e.stopPropagation();
                              setActionError('');
                              setConfirmDeleteId(project.id);
                            }}
                            disabled={Boolean(deletingId)}
                            className="bm-btn bm-btn-ghost bm-btn-icon bm-btn-sm"
                            style={{ color: 'var(--color-text-muted)' }}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
