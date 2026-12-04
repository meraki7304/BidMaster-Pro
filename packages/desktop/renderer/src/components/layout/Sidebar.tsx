import { useEffect, useMemo } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  FileSearch,
  PenTool,
  Download,
  ShieldCheck,
  Wand2,
  FilePenLine,
  BookOpen,
  Newspaper,
  Gauge,
  Settings,
  Check,
  Lock,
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
import Tooltip from '@/components/common/Tooltip';
import { Button } from '@/components/ui/button';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { cn, focusRing } from '@/lib/utils';

const TASK_TYPE_TO_NAV_PATH: Record<string, string> = {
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

  full_check: '/check',
  upload_full_check: '/check',
  single_check: '/check',
  upload_single_check: '/check',
  selfcheck_rerun: '/check',

  project_format_check: '/export',
  project_export: '/export',
  volume_plan: '/export',
  volume_export: '/export',

  doc_format: '/format',
  doc_revision: '/format',

  kb_upload: '/knowledge',
  kb_reindex: '/knowledge',

  news_crawl: '/news',
  news_ai_pick: '/news',
  news_task_run: '/news',
  news_semantic_filter: '/news',
  news_refresh_hot: '/news',
  news_to_project: '/news',
};

const TASK_TYPE_FALLBACK_LABEL: Record<string, string> = {
  score_coverage_check: '评分项AI核对中',
  chapter_image_gen: '章节AI配图生成中',
  volume_plan: 'AI智能分册中',
  volume_export: '分册独立导出中',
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

type StepTone = 'primary' | 'success' | 'teal';

const pipelineSteps: { path: string; icon: typeof FileSearch; label: string; step: number; desc: string; tone: StepTone }[] = [
  {
    path: '/interpret',
    icon: FileSearch,
    label: '招标解读',
    step: 1,
    desc: '上传招标文件，提取实质要求与评分点',
    tone: 'primary',
  },
  {
    path: '/generate',
    icon: PenTool,
    label: '投标生成',
    step: 2,
    desc: '编排目录、撰写与精修正文',
    tone: 'success',
  },
  {
    path: '/export',
    icon: Download,
    label: '标书导出',
    step: 3,
    desc: '章节进度汇总，套用模板导出Word/PDF',
    tone: 'teal',
  },
];

/** 流程步骤按环节取色 */
const STEP_TONE_CLASS: Record<
  StepTone,
  {
    /** 当前所在步骤的整行：浅底 + 环节色文字 */
    activeRow: string;
    /** 序号圆：当前步骤（实色） */
    badgeActive: string;
    /** 序号圆：已完成或有后台任务（浅底 + 环节色描边） */
    badgeReached: string;
    /** “已完成”文字 */
    text: string;
    /** 已完成步骤下方的连接线 */
    line: string;
  }
> = {
  primary: {
    activeRow: 'bg-primary-soft text-primary',
    badgeActive: 'border-primary bg-primary text-primary-foreground',
    badgeReached: 'border-primary bg-primary-soft text-primary',
    text: 'text-primary',
    line: 'bg-primary',
  },
  success: {
    activeRow: 'bg-success-soft text-success-strong',
    badgeActive: 'border-success bg-success text-primary-foreground',
    badgeReached: 'border-success bg-success-soft text-success-strong',
    text: 'text-success-strong',
    line: 'bg-success',
  },
  teal: {
    activeRow: 'bg-teal-soft text-teal',
    badgeActive: 'border-teal bg-teal text-primary-foreground',
    badgeReached: 'border-teal bg-teal-soft text-teal',
    text: 'text-teal',
    line: 'bg-teal',
  },
};

/** 后台任务进度胶囊：环节色文字 + 约 20% 的环节色描边；所在行已是浅底时胶囊改用白底 */
const PILL_TONE_CLASS: Record<StepTone, string> = {
  primary: 'border-primary/20 bg-primary-soft text-primary',
  success: 'border-success/20 bg-success-soft text-success-strong',
  teal: 'border-teal/20 bg-teal-soft text-teal',
};

/** 收起状态下图标角上的任务圆点：实色 + 约 15% 的外圈光晕 */
const DOT_TONE_CLASS: Record<StepTone, string> = {
  primary: 'bg-primary ring-primary/15',
  success: 'bg-success ring-success/15',
  teal: 'bg-teal ring-teal/15',
};

const NAV_ITEM_BASE = cn(
  'mx-2.5 my-0.5 flex items-center gap-2.5 rounded-md px-3 py-2 text-sm no-underline transition-colors outline-none',
  focusRing,
);
const NAV_ITEM_COLLAPSED = 'min-h-10 justify-center px-2 py-2.5';
const STEP_ITEM_BASE = cn(
  'mx-2.5 my-0.5 flex items-center gap-2.5 rounded-md px-2.5 py-2 no-underline transition-colors outline-none',
  focusRing,
);
const STEP_ITEM_COLLAPSED = 'min-h-10 justify-center px-2 py-2';

const standaloneTools = [
  { path: '/check', icon: ShieldCheck, label: '标书合规审查', desc: '外部标书对比 / 站内项目体检' },
  { path: '/format', icon: Wand2, label: 'Word 排版', desc: '本地文档排版 / 格式检查' },
  { path: '/template-filler', icon: FilePenLine, label: '需求书填充', desc: '上传 Word 模板自动填充企业档案与知识库数据' },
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

  // 路由变化时收起手机导航抽屉
  useEffect(() => {
    setMobileSidebarOpen(false);
  }, [currentPath, setMobileSidebarOpen]);

  // 视口从手机变宽到桌面时收起抽屉
  useEffect(() => {
    if (!isMobile && mobileSidebarOpen) {
      setMobileSidebarOpen(false);
    }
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
    { path: '/knowledge', icon: BookOpen, label: '知识库', desc: '参考文档/企业档案/资质证照' },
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

  const renderProgressPill = (task: BackgroundTaskResponse, tone: StepTone = 'primary', onTintedRow = false) => {
    const pct = formatTaskPercent(task.progress);
    const label = pct > 0 ? `${pct}%` : '执行中';
    return (
      <span
        className={cn(
          'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-1 text-2xs leading-none font-semibold whitespace-nowrap',
          PILL_TONE_CLASS[tone],
          onTintedRow && 'bg-card',
        )}
      >
        <Spinner aria-hidden="true" className="size-3 shrink-0" />
        <span>{label}</span>
      </span>
    );
  };

  const renderCollapsedDot = (tone: StepTone = 'primary') => (
    <span
      className={cn(
        'absolute -top-0.75 -right-0.75 size-2 animate-pulse rounded-full border-[1.5px] border-card ring-2',
        DOT_TONE_CLASS[tone],
      )}
      aria-hidden="true"
    />
  );

  const handleNavClick = () => {
    if (isMobile) {
      setMobileSidebarOpen(false);
    }
  };

  // 导航项的说明放在悬停提示里：桌面侧栏提示在右侧，手机抽屉里在下方
  const navTipPlacement = isMobile ? 'bottom' : 'right';

  const renderNavItem = (item: { path: string; icon: typeof LayoutDashboard; label: string; desc: string }) => {
    const navTaskInfo = activeTaskByPath[item.path];
    const navTask = navTaskInfo?.task ?? null;
    const itemTitle = navTask
      ? getTaskTooltip(navTask, item.label, navTaskInfo?.count ?? 1)
      : isCollapsed
        ? `${item.label} · ${item.desc}`
        : item.desc;
    return (
      <Tooltip key={item.path} content={itemTitle} placement={navTipPlacement} display="block">
        <NavLink
          to={item.path}
          onClick={handleNavClick}
          className={({ isActive }) =>
            cn(
              NAV_ITEM_BASE,
              isActive
                ? 'bg-primary-soft font-semibold text-primary'
                : 'font-medium text-body hover:bg-muted hover:text-foreground',
              isCollapsed && NAV_ITEM_COLLAPSED,
            )
          }
        >
          <span className="relative inline-flex shrink-0">
            <item.icon className="size-4" />
            {isCollapsed && navTask && renderCollapsedDot()}
          </span>
          {!isCollapsed && (
            <>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {navTask && renderProgressPill(navTask)}
            </>
          )}
        </NavLink>
      </Tooltip>
    );
  };

  const sidebarContent = (
    <>
      {/* macOS 交通灯避让拖拽区 */}
      {isMacDesktop && <div className="bm-titlebar-drag h-7 min-h-7 shrink-0" />}

      {/* 品牌区 */}
      <div
        className={cn(
          !isMobile && isElectron ? 'bm-titlebar-drag' : undefined,
          'flex h-(--header-height) shrink-0 items-center gap-2 border-b border-b-muted',
          isCollapsed ? 'justify-center px-2.5' : 'justify-between pr-3 pl-4',
        )}
      >
        <Tooltip
          content="BidMaster Pro（点击回到工作台）"
          placement="right"
          disabled={!isCollapsed}
          wrapperClassName={cn('min-w-0', isCollapsed ? 'flex-none' : 'flex-1')}
        >
          <div
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5"
            onClick={() => {
              navigate('/dashboard');
              handleNavClick();
            }}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                navigate('/dashboard');
                handleNavClick();
              }
            }}
          >
            <img className="size-8 shrink-0 rounded-md object-contain" src={logoImg} alt="BidMaster Pro" />
            {!isCollapsed && (
              <div className="min-w-0">
                <h1 className="m-0 truncate text-base leading-tight font-bold tracking-tight text-foreground">
                  BidMaster Pro
                </h1>
              </div>
            )}
          </div>
        </Tooltip>

        {isMobile ? (
          <SheetClose asChild>
            <Button variant="ghost" size="icon-sm" type="button" aria-label="关闭导航菜单">
              <X className="size-5" />
            </Button>
          </SheetClose>
        ) : !isCollapsed ? (
          <Tooltip content="收起导航栏" placement="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              onClick={toggleSidebar}
              aria-label="收起导航栏"
              className="bm-titlebar-no-drag hover:not-disabled:border-border"
            >
              <PanelLeftClose className="size-4" />
            </Button>
          </Tooltip>
        ) : null}
      </div>

      {/* 收起状态：顶部的展开按钮 */}
      {!isMobile && isCollapsed && (
        <div className="flex shrink-0 justify-center border-b border-b-muted px-2.5 pt-2 pb-1">
          <Tooltip content="展开导航栏" placement="right">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={toggleSidebar}
              aria-label="展开导航栏"
              className="h-8 w-10 border-border bg-muted/50 px-0 hover:not-disabled:border-border"
            >
              <PanelLeftOpen className="size-4" />
            </Button>
          </Tooltip>
        </div>
      )}

      {/* 可滚动的导航区 */}
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        {/* 工作台 */}
        <div className="pt-2 pb-0.5">
          <Tooltip content="工作台" placement={navTipPlacement} display="block" disabled={!isCollapsed}>
            <NavLink
              to="/dashboard"
              onClick={handleNavClick}
              className={({ isActive }) =>
                cn(
                  NAV_ITEM_BASE,
                  isActive
                    ? 'bg-primary-soft font-semibold text-primary'
                    : 'font-medium text-body hover:bg-muted hover:text-foreground',
                  isCollapsed && NAV_ITEM_COLLAPSED,
                )
              }
            >
              <LayoutDashboard className="size-4 shrink-0" />
              {!isCollapsed && <span>工作台</span>}
            </NavLink>
          </Tooltip>
        </div>

        {/* 投标工作流 */}
        {!isCollapsed && (
          <div className="px-5 pt-2 pb-1">
            <div className="text-2xs font-semibold tracking-wider text-muted-foreground">投标工作流</div>
          </div>
        )}

        <div className="relative pb-1">
          {pipelineSteps.map((step, idx) => {
            const stepAccess = workflowState.steps[idx];
            const isLast = idx === pipelineSteps.length - 1;
            const isActive = currentPath === step.path;
            const isCompleted = stepAccess.completed;
            const navTaskInfo = activeTaskByPath[step.path];
            const navTask = navTaskInfo?.task ?? null;
            const isLocked = !stepAccess.unlocked && !isActive && !navTask;
            const toneClass = STEP_TONE_CLASS[step.tone];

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
                  className={cn(
                    'relative z-raised flex size-6.5 shrink-0 items-center justify-center rounded-full border-[1.5px] text-xs font-semibold transition-colors',
                    isActive
                      ? toneClass.badgeActive
                      : isCompleted || navTask
                        ? toneClass.badgeReached
                        : 'border-input bg-muted/50 text-muted-foreground',
                  )}
                >
                  {!isActive && isCompleted && !navTask ? (
                    <Check className="size-3.5" strokeWidth={2.6} />
                  ) : (
                    <span>{step.step}</span>
                  )}
                  {isCollapsed && navTask && renderCollapsedDot(step.tone)}
                </div>

                {!isCollapsed && (
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className={cn(
                          'truncate text-sm',
                          isActive || navTask ? 'font-semibold' : 'font-medium',
                          isLocked ? 'text-muted-foreground' : isActive ? 'text-foreground' : 'text-body',
                        )}
                      >
                        {step.label}
                      </span>
                      {navTask ? (
                        renderProgressPill(navTask, step.tone, isActive)
                      ) : isLocked ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                          <Lock className="size-3" />
                        </span>
                      ) : isCompleted ? (
                        <span className={cn('shrink-0 text-2xs font-medium', toneClass.text)}>已完成</span>
                      ) : null}
                    </div>
                  </div>
                )}
              </>
            );

            return (
              <div className="relative" key={step.path}>
                {!isLast && !isCollapsed && (
                  <div
                    className={cn(
                      'pointer-events-none absolute top-8 left-8 h-4.5 w-0.5 rounded-xs',
                      isCompleted ? cn(toneClass.line, 'opacity-50') : 'bg-border',
                    )}
                    aria-hidden="true"
                  />
                )}

                <Tooltip content={itemTitle} placement={navTipPlacement} display="block">
                  {isLocked ? (
                    <Button
                      variant="ghost"
                      type="button"
                      disabled
                      aria-disabled="true"
                      className={cn(
                        STEP_ITEM_BASE,
                        'h-auto w-[calc(100%-1.25rem)] justify-start text-left font-normal text-body',
                        isCollapsed && 'min-h-10 justify-center p-2',
                      )}
                    >
                      {itemInner}
                    </Button>
                  ) : (
                    <NavLink
                      to={step.path}
                      onClick={handleNavClick}
                      className={cn(
                        STEP_ITEM_BASE,
                        isActive
                          ? toneClass.activeRow
                          : cn('hover:bg-muted', isCompleted ? 'text-foreground' : 'text-body'),
                        isCollapsed && STEP_ITEM_COLLAPSED,
                      )}
                    >
                      {itemInner}
                    </NavLink>
                  )}
                </Tooltip>
              </div>
            );
          })}
        </div>

        {/* 独立工具箱 */}
        <div
          className={cn('mt-1 border-t border-t-muted', isCollapsed ? 'px-2.5 pt-1.5 pb-1' : 'px-5 pt-2 pb-1')}
        >
          {!isCollapsed && (
            <div className="text-2xs font-semibold tracking-wider text-muted-foreground">独立工具箱</div>
          )}
        </div>

        <div>{standaloneTools.map((item) => renderNavItem(item))}</div>

        {/* 资讯与管理 */}
        <div
          className={cn('mt-1.5 border-t border-t-muted', isCollapsed ? 'px-2.5 pt-1.5 pb-1' : 'px-5 pt-2 pb-1')}
        >
          {!isCollapsed && (
            <div className="text-2xs font-semibold tracking-wider text-muted-foreground">资讯与管理</div>
          )}
        </div>

        <div className="pb-1.5">{otherNavItems.map((item) => renderNavItem(item))}</div>
      </div>

      {/* 底部版本号（收起导航栏的按钮在顶部） */}
      {(isMobile || !isCollapsed) && (
        <div className="shrink-0 border-t border-t-muted px-4 py-2 text-center text-2xs text-muted-foreground">
          BidMaster Pro v0.1.0
        </div>
      )}
    </>
  );

  if (isMobile) {
    return (
      <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
        <SheetContent
          side="left"
          showCloseButton={false}
          className="w-67 max-w-[84vw] pb-[env(safe-area-inset-bottom,0px)] text-foreground select-none"
        >
          <SheetTitle className="sr-only">主导航菜单</SheetTitle>
          {sidebarContent}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      className={cn(
        'flex flex-col overflow-hidden border-r bg-card text-foreground transition-[width,min-width] select-none',
        isCollapsed ? 'w-17 min-w-17' : 'w-(--sidebar-width) min-w-(--sidebar-width)',
      )}
      data-collapsed={isCollapsed ? 'true' : 'false'}
    >
      {sidebarContent}
    </aside>
  );
}
