import { useEffect, useMemo } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  FileSearch,
  PenTool,
  Download,
  ShieldCheck,
  Wand2,
  BookOpen,
  Newspaper,
  Gauge,
  Settings,
  Check,
  Lock,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from 'lucide-react';
import logoImg from '../../assets/logo.png';
import { getDesktopPlatform, isElectronApp, type BackgroundTaskResponse } from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { useTaskStore } from '../../stores/taskStore';
import { useResponsive } from '../../hooks/useResponsive';
import { canAccessAdminConsole, hasAnyPermission } from '../../utils/permissions';
import { getProjectWorkflowState } from '../../utils/workflow';

const TASK_TYPE_TO_NAV_PATH: Record<string, string> = {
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

  full_check: '/check',
  upload_full_check: '/check',
  single_check: '/check',
  upload_single_check: '/check',
  selfcheck_rerun: '/check',

  project_format_check: '/export',
  project_export: '/export',

  doc_format: '/format',
  doc_revision: '/format',

  kb_upload: '/knowledge',

  news_crawl: '/news',
  news_ai_pick: '/news',
  news_task_run: '/news',
  news_semantic_filter: '/news',
  news_refresh_hot: '/news',
  news_to_project: '/news',
};

const TASK_TYPE_FALLBACK_LABEL: Record<string, string> = {
  chapter_image_gen: '章节AI配图生成中',
  news_crawl: '商机资讯采集中',
  news_ai_pick: 'AI筛选商机中',
  news_task_run: '监控任务采集中',
  news_semantic_filter: 'AI语义筛选商机中',
  news_refresh_hot: '刷新今日热点商机中',
  news_to_project: '商机一键立项中',
};

const PROJECT_SCOPED_NAV_PATHS = new Set(['/interpret', '/generate', '/check', '/export']);
const PROJECTLESS_CHECK_TASK_TYPES = new Set(['upload_full_check', 'upload_single_check']);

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

const pipelineSteps = [
  {
    path: '/interpret',
    icon: FileSearch,
    label: '招标解读',
    step: 1,
    desc: '上传招标文件，提取实质要求与评分点',
    color: '#2563eb',
    tint: '#eff6ff',
  },
  {
    path: '/generate',
    icon: PenTool,
    label: '投标生成',
    step: 2,
    desc: '编排目录、撰写与精修正文',
    color: '#059669',
    tint: '#ecfdf5',
  },
  {
    path: '/export',
    icon: Download,
    label: '标书导出',
    step: 3,
    desc: '章节进度汇总，套用模板导出Word/PDF',
    color: '#0f766e',
    tint: '#f0fdfa',
  },
];

const standaloneTools = [
  { path: '/check', icon: ShieldCheck, label: '标书合规审查', desc: '本地标书对比 / 站内项目体检' },
  { path: '/format', icon: Wand2, label: 'Word 排版', desc: '本地文档排版 / 格式检查' },
];

export default function Sidebar() {
  const location = useLocation();
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const authRequired = useAppStore((s) => s.authRequired);
  const user = useAppStore((s) => s.user);
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const mobileSidebarOpen = useAppStore((s) => s.mobileSidebarOpen);
  const setMobileSidebarOpen = useAppStore((s) => s.setMobileSidebarOpen);
  const activeTasks = useTaskStore((s) => s.activeTasks);
  const currentPath = location.pathname;

  const isCollapsed = isMobile ? false : sidebarCollapsed;

  // Close mobile drawer when route changes
  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [currentPath, setMobileSidebarOpen]);

  // Close mobile drawer if viewport expands to desktop
  useEffect(() => {
    if (!isMobile && mobileSidebarOpen) {
      setMobileSidebarOpen(false);
    }
  }, [isMobile, mobileSidebarOpen, setMobileSidebarOpen]);

  // Support Esc to close mobile drawer and lock body scroll while open
  useEffect(() => {
    if (!isMobile || !mobileSidebarOpen) return undefined;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileSidebarOpen(false);
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isMobile, mobileSidebarOpen, setMobileSidebarOpen]);

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const workflowState = getProjectWorkflowState(currentProject);
  const isElectron = isElectronApp();
  const isMacDesktop = !isMobile && isElectron && getDesktopPlatform() === 'darwin';

  const activeTaskByPath = useMemo(() => {
    const grouped = new Map<string, BackgroundTaskResponse[]>();
    for (const task of activeTasks) {
      if (task.status !== 'pending' && task.status !== 'running') continue;
      const taskType = task.task_type || '';
      const navPath = TASK_TYPE_TO_NAV_PATH[taskType];
      if (!navPath) continue;

      const taskProjectId = task.project_id ? String(task.project_id) : '';
      let matched = false;
      if (PROJECT_SCOPED_NAV_PATHS.has(navPath)) {
        if (navPath === '/check') {
          matched =
            (Boolean(currentProjectId) && taskProjectId === currentProjectId) ||
            (!taskProjectId && PROJECTLESS_CHECK_TASK_TYPES.has(taskType));
        } else {
          matched = Boolean(currentProjectId) && taskProjectId === currentProjectId;
        }
      } else {
        matched = !taskProjectId;
      }

      if (!matched) continue;
      const bucket = grouped.get(navPath);
      if (bucket) {
        bucket.push(task);
      } else {
        grouped.set(navPath, [task]);
      }
    }

    const result: Record<string, { task: BackgroundTaskResponse; count: number }> = {};
    for (const [path, list] of grouped.entries()) {
      const primary = pickPrimaryTask(list);
      if (primary) {
        result[path] = { task: primary, count: list.length };
      }
    }
    return result;
  }, [activeTasks, currentProjectId]);

  const showAdminConsole = canAccessAdminConsole(user, authRequired);
  const hasAdminSettings = authRequired
    ? hasAnyPermission(user, ['settings.llm', 'settings.rbac'], authRequired)
    : true;

  const otherNavItems = [
    { path: '/knowledge', icon: BookOpen, label: '企业资料与知识库', desc: '企业档案/证照库/知识库' },
    { path: '/news', icon: Newspaper, label: '资讯中心', desc: '今日热点/商机' },
    ...(showAdminConsole
      ? [{ path: '/admin', icon: Gauge, label: '管理中心', desc: '数据总览/全部项目/用量与费用/成员与日志' }]
      : []),
    {
      path: '/settings',
      icon: Settings,
      label: '平台设置',
      desc: authRequired
        ? hasAdminSettings
          ? '模型 / 模板 / 智能体 / 成员权限'
          : '运行参数 / 样式模板'
        : '模型 / 样式模板 / 智能体 / 参数',
    },
  ];

  const getTaskTooltip = (task: BackgroundTaskResponse, fallbackLabel: string, count: number) => {
    const pct = formatTaskPercent(task.progress);
    const msg =
      (task.progress_message || '').trim() ||
      (task.task_type && TASK_TYPE_FALLBACK_LABEL[task.task_type]) ||
      `${fallbackLabel}执行中`;
    const suffix = pct > 0 ? ` (${pct}%)` : ' (执行中)';
    const multi = count > 1 ? ` · 共 ${count} 个任务运行中` : '';
    return `${msg}${suffix}${multi}`;
  };

  const renderProgressPill = (
    task: BackgroundTaskResponse,
    accentColor: string = 'var(--color-primary)',
    tintBg: string = 'var(--color-primary-light)',
  ) => {
    const pct = formatTaskPercent(task.progress);
    const label = pct > 0 ? `${pct}%` : '执行中';
    return (
      <span
        title={
          (task.progress_message || '').trim() ||
          (task.task_type && TASK_TYPE_FALLBACK_LABEL[task.task_type]) ||
          `后台任务${label}`
        }
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '3px',
          fontSize: '11px',
          lineHeight: 1,
          padding: '3px 6px',
          borderRadius: '999px',
          background: tintBg,
          color: accentColor,
          border: `1px solid ${accentColor}38`,
          fontWeight: 600,
          flexShrink: 0,
          whiteSpace: 'nowrap',
        }}
      >
        <Loader2 size={11} className="animate-spin" style={{ flexShrink: 0 }} />
        <span>{label}</span>
      </span>
    );
  };

  const renderCollapsedDot = (accentColor: string = 'var(--color-primary)') => (
    <span
      className="animate-pulse"
      aria-hidden="true"
      style={{
        position: 'absolute',
        top: '-3px',
        right: '-3px',
        width: '8px',
        height: '8px',
        borderRadius: '50%',
        background: accentColor,
        border: '1.5px solid var(--color-surface)',
        boxShadow: `0 0 0 2px ${accentColor}26`,
      }}
    />
  );

  if (isMobile && !mobileSidebarOpen) {
    return null;
  }

  const handleNavClick = () => {
    if (isMobile) {
      setMobileSidebarOpen(false);
    }
  };

  const sidebarContent = (
    <>
      {/* macOS 交通灯避让拖拽区 */}
      {isMacDesktop && (
        <div
          className="bm-titlebar-drag"
          style={{ height: '28px', minHeight: '28px', flexShrink: 0 }}
        />
      )}

      {/* Brand Header */}
      <div
        className={!isMobile && isElectron ? 'bm-titlebar-drag' : undefined}
        style={{
          height: 'var(--header-height)',
          padding: isCollapsed ? '0 10px' : '0 12px 0 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: isCollapsed ? 'center' : 'space-between',
          gap: '8px',
          borderBottom: '1px solid var(--color-surface-muted)',
          flexShrink: 0,
        }}
      >
        <div
          onClick={() => {
            navigate('/dashboard');
            handleNavClick();
          }}
          role="button"
          tabIndex={0}
          title={isCollapsed ? 'BidMaster Pro（点击回到工作台）' : undefined}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              navigate('/dashboard');
              handleNavClick();
            }
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            cursor: 'pointer',
            minWidth: 0,
            flex: isCollapsed ? '0 0 auto' : 1,
          }}
        >
          <img
            src={logoImg}
            alt="BidMaster Pro"
            style={{
              width: '32px',
              height: '32px',
              borderRadius: '8px',
              objectFit: 'contain',
              flexShrink: 0,
            }}
          />
          {!isCollapsed && (
            <div style={{ minWidth: 0 }}>
              <h1
                style={{
                  fontSize: '15px',
                  fontWeight: 700,
                  color: 'var(--color-text)',
                  lineHeight: 1.2,
                  letterSpacing: '-0.01em',
                  margin: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                BidMaster Pro
              </h1>
              <p
                style={{
                  fontSize: '11px',
                  color: 'var(--color-text-muted)',
                  lineHeight: 1.25,
                  marginTop: '1px',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                全流程智能招投标平台
              </p>
            </div>
          )}
        </div>

        {isMobile ? (
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(false)}
            aria-label="关闭导航菜单"
            title="关闭导航菜单"
            className="bm-sidebar-toggle-btn"
            style={{ width: '32px', height: '32px' }}
          >
            <X size={17} />
          </button>
        ) : !isCollapsed ? (
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label="收起导航栏"
            title="收起导航栏"
            className="bm-sidebar-toggle-btn bm-titlebar-no-drag"
          >
            <PanelLeftClose size={16} />
          </button>
        ) : null}
      </div>

      {/* Collapsed top quick expand control */}
      {!isMobile && isCollapsed && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'center',
            padding: '8px 10px 4px',
            borderBottom: '1px solid var(--color-surface-muted)',
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            onClick={toggleSidebar}
            aria-label="展开导航栏"
            title="展开导航栏"
            className="bm-sidebar-toggle-btn"
            style={{
              width: '40px',
              height: '32px',
              borderColor: 'var(--color-border)',
              background: 'var(--color-surface-subtle)',
            }}
          >
            <PanelLeftOpen size={16} />
          </button>
        </div>
      )}

      {/* Scrollable Navigation Region */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
      {/* Primary Workspace Link */}
      <div style={{ paddingTop: '8px', paddingBottom: '2px' }}>
        <NavLink
          to="/dashboard"
          title="工作台"
          onClick={handleNavClick}
          className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
          style={isCollapsed ? { justifyContent: 'center', padding: '10px 8px', minHeight: '40px' } : undefined}
        >
          <LayoutDashboard size={16} style={{ flexShrink: 0 }} />
          {!isCollapsed && <span>工作台</span>}
        </NavLink>
      </div>

      {/* Bidding Pipeline Section */}
      {!isCollapsed && (
        <div style={{ padding: '8px 18px 4px' }}>
          <div
            style={{
              fontSize: '11px',
              fontWeight: 600,
              color: 'var(--color-text-muted)',
              letterSpacing: '0.05em',
            }}
          >
            投标工作流
          </div>
        </div>
      )}

      <div style={{ position: 'relative', paddingBottom: '4px' }}>
        {pipelineSteps.map((step, idx) => {
          const stepAccess = workflowState.steps[idx];
          const isLast = idx === pipelineSteps.length - 1;
          const isActive = currentPath === step.path;
          const isCompleted = stepAccess.completed;
          const navTaskInfo = activeTaskByPath[step.path];
          const navTask = navTaskInfo?.task ?? null;
          const isLocked = !stepAccess.unlocked && !isActive && !navTask;

          const itemTitle = navTask
            ? getTaskTooltip(navTask, step.label, navTaskInfo?.count ?? 1)
            : isLocked
              ? `${step.label} · ${stepAccess.disabledReason}`
              : isCollapsed
                ? `第 ${step.step} 步 ${step.label} · ${step.desc}`
                : step.desc;

          const itemInner = (
            <>
              <div
                style={{
                  width: '26px',
                  height: '26px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  position: 'relative',
                  zIndex: 1,
                  background: isActive
                    ? step.color
                    : isCompleted || navTask
                      ? step.tint
                      : 'var(--color-surface-subtle)',
                  border: isActive || isCompleted || navTask
                    ? `1.5px solid ${step.color}`
                    : '1.5px solid var(--color-border-strong)',
                  color: isActive ? '#ffffff' : isCompleted || navTask ? step.color : 'var(--color-text-secondary)',
                  fontSize: '12px',
                  fontWeight: 600,
                  transition: 'all var(--transition-fast)',
                }}
              >
                {!isActive && isCompleted && !navTask ? <Check size={13} strokeWidth={2.6} /> : <span>{step.step}</span>}
                {isCollapsed && navTask && renderCollapsedDot(step.color)}
              </div>

              {!isCollapsed && (
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '6px',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '13px',
                        fontWeight: isActive || navTask ? 600 : 500,
                        color: isLocked
                          ? 'var(--color-text-muted)'
                          : isActive
                            ? 'var(--color-text)'
                            : 'var(--color-text-body)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {step.label}
                    </span>
                    {navTask ? (
                      renderProgressPill(navTask, step.color, isActive ? '#ffffff' : step.tint)
                    ) : isActive ? (
                      <span
                        style={{
                          fontSize: '11px',
                          lineHeight: 1,
                          padding: '3px 6px',
                          borderRadius: '999px',
                          background: '#ffffff',
                          color: step.color,
                          border: `1px solid ${step.color}30`,
                          fontWeight: 600,
                          flexShrink: 0,
                        }}
                      >
                        进行中
                      </span>
                    ) : isLocked ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                          fontSize: '11px',
                          color: 'var(--color-text-muted)',
                          flexShrink: 0,
                        }}
                      >
                        <Lock size={11} />
                      </span>
                    ) : isCompleted ? (
                      <span
                        style={{
                          fontSize: '11px',
                          color: step.color,
                          fontWeight: 500,
                          flexShrink: 0,
                        }}
                      >
                        已完成
                      </span>
                    ) : null}
                  </div>
                </div>
              )}
            </>
          );

          return (
            <div key={step.path} style={{ position: 'relative' }}>
              {!isLast && !isCollapsed && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: '32px',
                    top: '32px',
                    width: '2px',
                    height: '18px',
                    background: isCompleted ? step.color : 'var(--color-border)',
                    opacity: isCompleted ? 0.5 : 1,
                    borderRadius: '1px',
                    pointerEvents: 'none',
                  }}
                />
              )}

              {isLocked ? (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  title={itemTitle}
                  className="bm-step-nav-item is-locked"
                  style={isCollapsed ? { justifyContent: 'center', padding: '7px 8px', minHeight: '40px' } : undefined}
                >
                  {itemInner}
                </button>
              ) : (
                <NavLink
                  to={step.path}
                  title={itemTitle}
                  onClick={handleNavClick}
                  className="bm-step-nav-item"
                  style={{
                    background: isActive ? step.tint : undefined,
                    color: isActive ? step.color : isCompleted ? 'var(--color-text)' : 'var(--color-text-body)',
                    ...(isCollapsed ? { justifyContent: 'center', padding: '7px 8px', minHeight: '40px' } : {}),
                  }}
                >
                  {itemInner}
                </NavLink>
              )}
            </div>
          );
        })}
      </div>

      {/* Standalone Tools */}
      <div
        style={{
          padding: isCollapsed ? '6px 10px 3px' : '8px 18px 4px',
          marginTop: '4px',
          borderTop: '1px solid var(--color-surface-muted)',
        }}
      >
        {!isCollapsed && (
          <div
            style={{
              fontSize: '11px',
              fontWeight: 600,
              color: 'var(--color-text-muted)',
              letterSpacing: '0.05em',
            }}
          >
            独立工具箱
          </div>
        )}
      </div>

      <div>
        {standaloneTools.map((item) => {
          const navTaskInfo = activeTaskByPath[item.path];
          const navTask = navTaskInfo?.task ?? null;
          const itemTitle = navTask
            ? getTaskTooltip(navTask, item.label, navTaskInfo?.count ?? 1)
            : isCollapsed
              ? `${item.label} · ${item.desc}`
              : item.desc;
          return (
            <NavLink
              key={item.path}
              to={item.path}
              title={itemTitle}
              onClick={handleNavClick}
              className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
              style={isCollapsed ? { justifyContent: 'center', padding: '10px 8px', minHeight: '40px' } : undefined}
            >
              <span style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
                <item.icon size={16} />
                {isCollapsed && navTask && renderCollapsedDot()}
              </span>
              {!isCollapsed && (
                <>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.label}
                  </span>
                  {navTask && renderProgressPill(navTask)}
                </>
              )}
            </NavLink>
          );
        })}
      </div>

      {/* Information & Administration */}
      <div
        style={{
          padding: isCollapsed ? '6px 10px 3px' : '8px 18px 4px',
          marginTop: '6px',
          borderTop: '1px solid var(--color-surface-muted)',
        }}
      >
        {!isCollapsed && (
          <div
            style={{
              fontSize: '11px',
              fontWeight: 600,
              color: 'var(--color-text-muted)',
              letterSpacing: '0.05em',
            }}
          >
            资讯与管理
          </div>
        )}
      </div>

      <div style={{ paddingBottom: '6px' }}>
        {otherNavItems.map((item) => {
          const navTaskInfo = activeTaskByPath[item.path];
          const navTask = navTaskInfo?.task ?? null;
          const itemTitle = navTask
            ? getTaskTooltip(navTask, item.label, navTaskInfo?.count ?? 1)
            : isCollapsed
              ? `${item.label} · ${item.desc}`
              : item.desc;
          return (
            <NavLink
              key={item.path}
              to={item.path}
              title={itemTitle}
              onClick={handleNavClick}
              className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
              style={isCollapsed ? { justifyContent: 'center', padding: '10px 8px', minHeight: '40px' } : undefined}
            >
              <span style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
                <item.icon size={16} />
                {isCollapsed && navTask && renderCollapsedDot()}
              </span>
              {!isCollapsed && (
                <>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.label}
                  </span>
                  {navTask && renderProgressPill(navTask)}
                </>
              )}
            </NavLink>
          );
        })}
      </div>
      </div>

      {/* Footer: Collapse/Expand control (Desktop) + Version */}
      {!isMobile ? (
        isCollapsed ? (
          <div
            style={{
              padding: '8px 10px',
              borderTop: '1px solid var(--color-surface-muted)',
              display: 'flex',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              onClick={toggleSidebar}
              aria-label="展开导航栏"
              title="展开导航栏"
              className="bm-sidebar-toggle-btn"
              style={{
                width: '40px',
                height: '34px',
                borderColor: 'var(--color-border)',
                background: 'var(--color-surface-subtle)',
              }}
            >
              <PanelLeftOpen size={16} />
            </button>
          </div>
        ) : (
          <div
            style={{
              borderTop: '1px solid var(--color-surface-muted)',
              flexShrink: 0,
            }}
          >
            <div style={{ padding: '6px 10px 4px' }}>
              <button
                type="button"
                onClick={toggleSidebar}
                className="bm-menu-item"
                style={{
                  padding: '6px 10px',
                  fontSize: '12px',
                  color: 'var(--color-text-secondary)',
                }}
              >
                <PanelLeftClose size={14} style={{ flexShrink: 0 }} />
                <span>收起导航栏</span>
              </button>
            </div>
            <div
              style={{
                padding: '4px 16px 8px',
                fontSize: '11px',
                color: 'var(--color-text-muted)',
                textAlign: 'center',
              }}
            >
              BidMaster Pro v0.1.0
            </div>
          </div>
        )
      ) : (
        <div
          style={{
            padding: '8px 16px',
            borderTop: '1px solid var(--color-surface-muted)',
            fontSize: '11px',
            color: 'var(--color-text-muted)',
            textAlign: 'center',
            flexShrink: 0,
          }}
        >
          BidMaster Pro v0.1.0
        </div>
      )}
    </>
  );

  if (isMobile) {
    return (
      <>
        <div
          className="bm-sidebar-mobile-backdrop"
          onClick={() => setMobileSidebarOpen(false)}
          aria-hidden="true"
        />
        <aside
          className="bm-sidebar-mobile-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="主导航菜单"
          style={{
            overflow: 'hidden',
            color: 'var(--color-text)',
            userSelect: 'none',
          }}
        >
          {sidebarContent}
        </aside>
      </>
    );
  }

  return (
    <aside
      data-collapsed={isCollapsed ? 'true' : 'false'}
      style={{
        width: isCollapsed ? '68px' : 'var(--sidebar-width)',
        minWidth: isCollapsed ? '68px' : 'var(--sidebar-width)',
        background: 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'var(--color-text)',
        borderRight: '1px solid var(--color-border)',
        userSelect: 'none',
        transition: 'width var(--transition-fast), min-width var(--transition-fast)',
      }}
    >
      {sidebarContent}
    </aside>
  );
}
