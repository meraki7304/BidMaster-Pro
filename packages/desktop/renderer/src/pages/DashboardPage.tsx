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
  ChevronDown,
  ChevronUp,
  Lightbulb,
  AlertCircle,
  ShieldAlert,
  Search,
  X,
  Lock,
  Loader2,
  RefreshCw,
  Trash2,
  RotateCcw,
  Users,
} from 'lucide-react';
import {
  getApiErrorMessage,
  getValidStoredToken,
  projectApi,
  type BackgroundTaskResponse,
  type Project,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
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
  interpret_scoring_matrix: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '评分矩阵重构中' },
  interpret_risk_alert: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '深度风险扫描中' },
  mandatory_extract: { route: '/interpret', color: '#2563eb', bg: '#eff6ff', fallbackLabel: '实质性条款扫描中' },

  outline_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '标书大纲生成中' },
  structure_gen: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '目录骨架套用中' },
  multi_agent_pipeline: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '智能流水线执行中' },
  agent_pipeline: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '智能流水线执行中' },
  agent_pipeline_resume: { route: '/generate', color: '#059669', bg: '#ecfdf5', fallbackLabel: '智能流水线恢复执行中' },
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
  news_semantic_filter: { route: '/news', color: '#2563eb', bg: '#eff6ff', fallbackLabel: 'AI语义筛选商机中' },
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
  { path: '/check?mode=upload', icon: ShieldAlert, label: '外部标书审查', desc: '独立上传文件执行合规对比', color: '#d97706', bg: '#fffbeb' },
  { path: '/format?tab=format', icon: Wand2, label: '外部Word排版', desc: '一键套用规范标书版式', color: '#475569', bg: '#f1f5f9' },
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

function formatCreatedDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export default function DashboardPage() {
  const {
    projects,
    projectsLoaded,
    projectsLoading,
    projectsError,
    refreshProjects,
    upsertProject,
    removeProject,
    setCurrentProject,
    currentProjectId,
    user,
  } = useAppStore();
  const [showCreate, setShowCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [projectScope, setProjectScope] = useState<'mine' | 'all'>('mine');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [showFlowGuide, setShowFlowGuide] = useState(false);
  const [activeGuideStep, setActiveGuideStep] = useState(0);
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

  const isAdmin = user?.role === 'admin';

  const loadProjects = async (scope: 'mine' | 'all' = projectScope) => {
    try {
      await refreshProjects(scope);
    } catch (e) {
      console.error('加载项目列表失败', e);
    }
  };

  useEffect(() => {
    const state = useAppStore.getState();
    const hasValidToken = Boolean(state.token || getValidStoredToken());
    if (state.authRequired && !hasValidToken) {
      return;
    }
    if (!state.projectsLoading) {
      void loadProjects('mine');
    }
  }, []);

  const handleSwitchScope = (nextScope: 'mine' | 'all') => {
    if (nextScope === projectScope) return;
    setProjectScope(nextScope);
    setConfirmDeleteId(null);
    setActionError('');
    void loadProjects(nextScope);
  };

  const handleDeleteProject = async (projectId: string) => {
    if (deletingId) return;
    setDeletingId(projectId);
    setActionError('');
    try {
      await projectApi.delete(projectId);
      removeProject(projectId);
      setConfirmDeleteId(null);
      void refreshProjects(projectScope).catch(() => undefined);
    } catch (e) {
      setActionError(getApiErrorMessage(e, '删除项目失败'));
    } finally {
      setDeletingId(null);
    }
  };

  const handleRestoreArchivedProject = async (projectId: string) => {
    if (restoringId) return;
    setRestoringId(projectId);
    setActionError('');
    try {
      await projectApi.updateStatus(projectId, 'created');
      await refreshProjects(projectScope);
    } catch (e) {
      setActionError(getApiErrorMessage(e, '恢复归档项目失败'));
    } finally {
      setRestoringId(null);
    }
  };

  const handleCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!trimmed || creating) return;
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
          workflow: res.data?.workflow,
        });
        setCurrentProject(newId);
      }
      setNewProjectName('');
      setShowCreate(false);
      void refreshProjects(projectScope).catch(() => undefined);
    } catch (e) {
      console.error('创建项目失败', e);
      setCreateError(getApiErrorMessage(e, '创建项目失败，请检查服务连接'));
    } finally {
      setCreating(false);
    }
  };

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const currentProjectTasks = currentProject ? activeTasksByProject.get(currentProject.id) || [] : [];
  const currentProjectPrimaryTask = pickPrimaryTask(currentProjectTasks);
  const currentWorkflow = getProjectWorkflowState(currentProject);
  const currentStep = currentWorkflow.currentStageIndex;
  const activeStepMeta =
    pipelineSteps.find((s) => s.path === currentWorkflow.recommendedPath) || pipelineSteps[0];
  const guideStepAccess = currentWorkflow.steps[activeGuideStep];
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
      if (q && !p.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [projects, statusFilter, searchQuery]);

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
      hint: '查看全部投标项目',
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

  const statusTabs: Array<{ key: StatusFilter; label: string; count: number }> = [
    { key: 'all', label: '全部', count: totalProjects },
    { key: 'in_progress', label: '进行中', count: inProgressProjects },
    { key: 'pending', label: '待启动', count: pendingProjects },
    { key: 'completed', label: '已完成', count: completedProjects },
  ];

  const activeGuide = pipelineSteps[activeGuideStep];

  return (
    <div className="bm-page">
      {/* 1. Compact Page Header */}
      <div className="bm-page-header">
        <div className="bm-page-header-main">
          <h2 className="bm-page-title">工作台</h2>
          <p className="bm-page-subtitle">
            统一管理投标项目，按「招标解读 → 投标生成 → 标书导出」三步推进
          </p>
        </div>
        <div className="bm-page-header-actions">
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
        </div>
      </div>

      {/* 2. Top-Pinned Focused Current Project Card */}
      <PageHelpGuide moduleKey="dashboard" />

      {currentProject && (
        <section
          aria-label="当前进行中项目"
          className="bm-card"
          style={{ position: 'relative', overflow: 'hidden', padding: '18px 22px' }}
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
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              flexWrap: 'wrap',
              marginBottom: '16px',
            }}
          >
            <div style={{ minWidth: 0, flex: '1 1 280px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                  marginBottom: '4px',
                }}
              >
                <span style={{ fontWeight: 600, color: 'var(--color-primary)' }}>
                  {isCurrentArchived
                    ? '已归档项目'
                    : isCurrentCompleted
                      ? '已完结项目'
                      : '当前焦点项目'}
                </span>
                {formatCreatedDate(currentProject.created_at) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>创建于 {formatCreatedDate(currentProject.created_at)}</span>
                  </>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <h3
                  style={{
                    fontSize: '16px',
                    fontWeight: 700,
                    color: 'var(--color-text)',
                    margin: 0,
                    lineHeight: 1.35,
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
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {isCurrentArchived && (
                <button
                  type="button"
                  disabled={restoringId === currentProject.id}
                  onClick={() => void handleRestoreArchivedProject(currentProject.id)}
                  className="bm-btn bm-btn-secondary"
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
              >
                <span>
                  {isCurrentDone ? '查看导出结果' : `继续推进（${activeStepMeta.label}）`}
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
                  title={`${stageText}${pct > 0 ? ` · ${pct}%` : ''}（点击进入查看实时进度）`}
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
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              gap: '10px',
            }}
          >
            {pipelineSteps.map((step, idx) => {
              const stepAccess = currentWorkflow.steps[idx];
              const isCompleted = stepAccess.completed;
              const isLocked = !stepAccess.unlocked;
              const isActive = !isLocked && currentWorkflow.recommendedPath === step.path && currentStep < 3;
              const stepTips = [
                '第 1 步：上传招标书 Word/PDF，让 AI 自动挑出 ★/▲ 废标红线、打分标准与高风险条款。',
                '第 2 步：对照评分点生成投标目录，逐章或一键批量撰写标书正文并精修配图。',
                '第 3 步：填写封面信息、选择公文或暗标排版样式，一键导出正式 Word / PDF 成稿。',
              ];

              return (
                <Tooltip
                  key={step.path}
                  display="block"
                  title={`第 ${idx + 1} 步：${step.label}`}
                  content={
                    isLocked
                      ? `${stepAccess.disabledReason}（${stepTips[idx]}）`
                      : stepTips[idx]
                  }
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

      {/* 3. Pure-White Interactive KPI Metric Cards (Click to Filter List) */}
      <section aria-label="项目统计筛选" className="bm-kpi-grid">
        {kpiCards.map((stat) => {
          const isSelected = statusFilter === stat.key;
          const kpiTips: Record<StatusFilter, string> = {
            all: '点击显示全部未归档的投标项目',
            in_progress: '点击只看正在执行招标解读或撰写投标书正文的项目',
            pending: '点击只看刚创建好、还没有上传招标书开始解读的新项目',
            completed: '点击只看已经定稿导出并标记为「已完成」的项目',
          };
          return (
            <Tooltip key={stat.key} display="block" title={stat.label} content={kpiTips[stat.key]}>
              <button
                type="button"
                onClick={() =>
                  setStatusFilter((prev) =>
                    prev === stat.key && stat.key !== 'all' ? 'all' : stat.key
                  )
                }
                className={`bm-kpi-card is-interactive ${stat.accentClass}${isSelected ? ' is-active' : ''}`}
                style={{ width: '100%' }}
              >
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">{stat.label}</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: stat.iconBg, color: stat.iconColor }}
                  >
                    <stat.icon size={15} />
                  </span>
                </div>
                <div className="bm-kpi-value">{stat.value}</div>
                <div className="bm-kpi-meta">
                  {isSelected && stat.key !== 'all' ? '已筛选此类项目（再次点击取消）' : stat.hint}
                </div>
              </button>
            </Tooltip>
          );
        })}
      </section>

      {/* 4. Compact Quick Entry Strip + Progressive Disclosure Workflow Guide */}
      <section aria-label="快捷入口与流程说明" className="bm-card bm-card-pad-sm">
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

          <button
            type="button"
            onClick={() => setShowFlowGuide((prev) => !prev)}
            className="bm-btn bm-btn-ghost bm-btn-sm"
            aria-expanded={showFlowGuide}
          >
            <Lightbulb size={14} color="var(--color-primary)" />
            <span>三步流程说明</span>
            {showFlowGuide ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>

        {showFlowGuide && (
          <div
            style={{
              marginTop: '14px',
              paddingTop: '14px',
              borderTop: '1px solid var(--color-border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
            }}
          >
            <div className="bm-toolbar">
              <div className="bm-segmented" role="tablist" aria-label="投标三步流程说明">
                {pipelineSteps.map((step, idx) => (
                  <button
                    key={step.path}
                    type="button"
                    role="tab"
                    aria-selected={activeGuideStep === idx}
                    onClick={() => setActiveGuideStep(idx)}
                    className={`bm-segmented-item${activeGuideStep === idx ? ' is-active' : ''}`}
                  >
                    <span>
                      {idx + 1}. {step.label}
                    </span>
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={!guideStepAccess.unlocked}
                onClick={() => {
                  if (guideStepAccess.unlocked) {
                    navigate(activeGuide.path);
                  }
                }}
                title={guideStepAccess.unlocked ? `进入${activeGuide.label}` : guideStepAccess.disabledReason}
                className="bm-btn bm-btn-soft bm-btn-sm"
                style={{ cursor: guideStepAccess.unlocked ? 'pointer' : 'not-allowed' }}
              >
                <span>进入{activeGuide.label}</span>
                {guideStepAccess.unlocked ? <ArrowRight size={13} /> : <Lock size={12} />}
              </button>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                gap: '12px',
              }}
            >
              <div
                style={{
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 600,
                    color: activeGuide.color,
                    marginBottom: '6px',
                  }}
                >
                  步骤输入
                </div>
                <div style={{ fontSize: '13px', color: 'var(--color-text-body)', lineHeight: 1.55 }}>
                  {activeGuide.input}
                </div>
              </div>

              <div
                style={{
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 600,
                    color: activeGuide.color,
                    marginBottom: '6px',
                  }}
                >
                  步骤产出
                </div>
                <div style={{ fontSize: '13px', color: 'var(--color-text-body)', lineHeight: 1.55 }}>
                  {activeGuide.output}
                </div>
              </div>

              <div
                style={{
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 600,
                    color: activeGuide.color,
                    marginBottom: '6px',
                  }}
                >
                  核心能力与规则
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {activeGuide.rules.map((rule, ri) => (
                    <div
                      key={ri}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: '6px',
                        fontSize: '12.5px',
                        color: 'var(--color-text-body)',
                        lineHeight: 1.45,
                      }}
                    >
                      <AlertCircle
                        size={13}
                        color={activeGuide.color}
                        style={{ flexShrink: 0, marginTop: '3px' }}
                      />
                      <span>{rule}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* 5. Core Project List Centerpiece */}
      <section aria-label="项目列表" className="bm-card bm-card-pad">
        <div className="bm-card-header" style={{ marginBottom: '16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <h3 className="bm-section-title">
              <FolderOpen size={16} color="var(--color-primary)" />
              <span>项目列表</span>
            </h3>
            <span className="bm-badge bm-badge-neutral">
              {filteredProjects.length === totalProjects
                ? `${totalProjects} 个项目`
                : `显示 ${filteredProjects.length} / ${totalProjects}`}
            </span>
            {isAdmin && (
              <div className="bm-segmented" role="tablist" aria-label="管理员项目视角">
                <button
                  type="button"
                  role="tab"
                  aria-selected={projectScope === 'mine'}
                  onClick={() => handleSwitchScope('mine')}
                  className={`bm-segmented-item${projectScope === 'mine' ? ' is-active' : ''}`}
                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                >
                  <span>我的项目</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={projectScope === 'all'}
                  onClick={() => handleSwitchScope('all')}
                  className={`bm-segmented-item${projectScope === 'all' ? ' is-active' : ''}`}
                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                >
                  <Users size={11} />
                  <span>全部用户项目（管理）</span>
                </button>
              </div>
            )}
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
                placeholder="搜索项目名称..."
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

            <div className="bm-segmented" role="tablist" aria-label="按项目状态筛选">
              {statusTabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === tab.key}
                  onClick={() => setStatusFilter(tab.key)}
                  className={`bm-segmented-item${statusFilter === tab.key ? ' is-active' : ''}`}
                  style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                >
                  <span>{tab.label}</span>
                  <span className="bm-tab-count">{tab.count}</span>
                </button>
              ))}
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
                placeholder="输入新投标项目名称，按回车确认..."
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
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
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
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
              正在连接服务并加载项目列表...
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
              还没有投标项目
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
              创建一个项目后，即可开始上传招标文件并启动 AI 解读与标书撰写
            </p>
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
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="bm-empty" style={{ padding: '36px 20px' }}>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '12px' }}>
              未找到符合当前筛选条件的项目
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
              const isArchived = project.status === 'archived';
              const isConfirmingDelete = confirmDeleteId === project.id;
              const isDeleting = deletingId === project.id;
              const isRestoring = restoringId === project.id;
              const isOtherOwner =
                projectScope === 'all' && Boolean(project.user_id) && project.user_id !== user?.id;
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
                >
                  {/* Left: Project Identity */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: '1 1 260px', minWidth: 0 }}>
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
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {project.name}
                        </span>
                        {isActive && (
                          <span className="bm-badge bm-badge-primary" style={{ height: '20px', fontSize: '11px' }}>
                            当前项目
                          </span>
                        )}
                        {isOtherOwner && (
                          <span
                            className="bm-badge bm-badge-neutral"
                            style={{ height: '20px', fontSize: '11px' }}
                            title={`归属用户 ID：${project.user_id}`}
                          >
                            归属 {String(project.user_id).slice(0, 8)}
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
                          gap: '8px',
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
                        {createdDate && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{createdDate}</span>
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
                          title={`${taskStageText}${taskPct > 0 ? ` · ${taskPct}%` : ''}（点击前往查看实时进度）`}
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
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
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
                        {isArchived && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRestoreArchivedProject(project.id);
                            }}
                            disabled={Boolean(restoringId) || Boolean(deletingId)}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            title="恢复归档项目为正常推进状态"
                          >
                            <RotateCcw size={12} />
                            <span>{isRestoring ? '恢复中...' : '恢复'}</span>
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
                      </>
                    )}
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
