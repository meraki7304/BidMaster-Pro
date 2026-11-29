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
} from 'lucide-react';
import { getApiErrorMessage, projectApi } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { getProjectDisplayStatus, getProjectWorkflowState } from '../utils/workflow';

type StatusFilter = 'all' | 'in_progress' | 'pending' | 'completed';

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

function matchesStatusFilter(status: string, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pending') return status === 'created';
  if (filter === 'completed') return status === 'completed' || status === 'archived';
  return !['completed', 'archived', 'created'].includes(status);
}

function formatCreatedDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export default function DashboardPage() {
  const { projects, refreshProjects, setCurrentProject, currentProjectId } = useAppStore();
  const [loading, setLoading] = useState(() => useAppStore.getState().projects.length === 0);
  const [showCreate, setShowCreate] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [showFlowGuide, setShowFlowGuide] = useState(false);
  const [activeGuideStep, setActiveGuideStep] = useState(0);
  const navigate = useNavigate();

  useEffect(() => {
    void loadProjects();
  }, []);

  const loadProjects = async () => {
    try {
      await refreshProjects();
    } catch (e) {
      console.error('加载项目列表失败', e);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateProject = async () => {
    const trimmed = newProjectName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError('');
    try {
      const res = await projectApi.create(trimmed);
      setNewProjectName('');
      setShowCreate(false);
      await loadProjects();
      const newId = res.data?.project_id || res.data?.id;
      if (newId) setCurrentProject(newId);
    } catch (e) {
      console.error('创建项目失败', e);
      setCreateError(getApiErrorMessage(e, '创建项目失败，请检查服务连接'));
    } finally {
      setCreating(false);
    }
  };

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const currentWorkflow = getProjectWorkflowState(currentProject);
  const currentStep = currentWorkflow.currentStageIndex;
  const activeStepMeta =
    pipelineSteps.find((s) => s.path === currentWorkflow.recommendedPath) || pipelineSteps[0];
  const guideStepAccess = currentWorkflow.steps[activeGuideStep];

  const totalProjects = projects.length;
  const completedProjects = projects.filter((p) => p.status === 'completed' || p.status === 'archived').length;
  const inProgressProjects = projects.filter((p) => !['completed', 'archived', 'created'].includes(p.status)).length;
  const pendingProjects = projects.filter((p) => p.status === 'created').length;

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (!matchesStatusFilter(p.status, statusFilter)) return false;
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
                <span style={{ fontWeight: 600, color: 'var(--color-primary)' }}>当前进行中项目</span>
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

            <button
              type="button"
              onClick={() => navigate(currentWorkflow.recommendedPath)}
              className="bm-btn bm-btn-primary"
            >
              <span>继续推进（{activeStepMeta.label}）</span>
              <ArrowRight size={14} />
            </button>
          </div>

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

              return (
                <button
                  key={step.path}
                  type="button"
                  disabled={isLocked}
                  onClick={() => {
                    if (!isLocked) navigate(step.path);
                  }}
                  title={isLocked ? stepAccess.disabledReason : `进入第 ${idx + 1} 步：${step.label}`}
                  style={{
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
              );
            })}
          </div>
        </section>
      )}

      {/* 3. Pure-White Interactive KPI Metric Cards (Click to Filter List) */}
      <section aria-label="项目统计筛选" className="bm-kpi-grid">
        {kpiCards.map((stat) => {
          const isSelected = statusFilter === stat.key;
          return (
            <button
              key={stat.key}
              type="button"
              onClick={() =>
                setStatusFilter((prev) =>
                  prev === stat.key && stat.key !== 'all' ? 'all' : stat.key
                )
              }
              className={`bm-kpi-card is-interactive ${stat.accentClass}${isSelected ? ' is-active' : ''}`}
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
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <h3 className="bm-section-title">
              <FolderOpen size={16} color="var(--color-primary)" />
              <span>项目列表</span>
            </h3>
            <span className="bm-badge bm-badge-neutral">
              {filteredProjects.length === totalProjects
                ? `${totalProjects} 个项目`
                : `显示 ${filteredProjects.length} / ${totalProjects}`}
            </span>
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

        {/* List Body */}
        {loading ? (
          <div className="bm-empty" style={{ padding: '44px 20px' }}>
            <p style={{ fontSize: '13px', margin: 0 }}>正在加载项目列表...</p>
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
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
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
                          {pStep >= 3 ? '三步流程已完结' : `第 ${stepIdx + 1}/3 步 · ${pipelineSteps[stepIdx].label}`}
                        </span>
                        {createdDate && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{createdDate}</span>
                          </>
                        )}
                      </div>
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
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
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
