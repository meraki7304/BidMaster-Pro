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
  Settings,
  Check,
  Lock,
} from 'lucide-react';
import logoImg from '../../assets/logo.png';
import { getDesktopPlatform, isElectronApp } from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { getProjectWorkflowState } from '../../utils/workflow';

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
    desc: '大纲编排覆盖诊断，AI撰写与改写正文',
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
  { path: '/check', icon: ShieldCheck, label: '标书合规审查', desc: '外部标书对比 / 站内项目体检' },
  { path: '/format', icon: Wand2, label: 'Word排版与模板', desc: '外部文档排版 / 样式模板配置' },
];

export default function Sidebar() {
  const location = useLocation();
  const navigate = useNavigate();
  const authRequired = useAppStore((s) => s.authRequired);
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const currentPath = location.pathname;

  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const workflowState = getProjectWorkflowState(currentProject);
  const isElectron = isElectronApp();
  const isMacDesktop = isElectron && getDesktopPlatform() === 'darwin';

  const otherNavItems = [
    { path: '/knowledge', icon: BookOpen, label: '企业知识库', desc: '历史标书/企业资料' },
    { path: '/news', icon: Newspaper, label: '资讯中心', desc: '今日热点/商机' },
    {
      path: '/settings',
      icon: Settings,
      label: '平台设置',
      desc: authRequired ? '模型/权限/技能' : '模型/连接/技能',
    },
  ];

  return (
    <aside
      style={{
        width: 'var(--sidebar-width)',
        minWidth: 'var(--sidebar-width)',
        background: 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        overflowY: 'auto',
        overflowX: 'hidden',
        color: 'var(--color-text)',
        borderRight: '1px solid var(--color-border)',
        userSelect: 'none',
      }}
    >
      {/* macOS 交通灯避让拖拽区 */}
      {isMacDesktop && (
        <div
          className="bm-titlebar-drag"
          style={{ height: '28px', minHeight: '28px', flexShrink: 0 }}
        />
      )}

      {/* Brand Header */}
      <div
        className={isElectron ? 'bm-titlebar-drag' : undefined}
        style={{
          height: 'var(--header-height)',
          padding: '0 16px',
          display: 'flex',
          alignItems: 'center',
          borderBottom: '1px solid var(--color-surface-muted)',
          flexShrink: 0,
        }}
      >
        <div
          onClick={() => navigate('/dashboard')}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') navigate('/dashboard');
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            cursor: 'pointer',
            minWidth: 0,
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
          <div style={{ minWidth: 0 }}>
            <h1
              style={{
                fontSize: '15px',
                fontWeight: 700,
                color: 'var(--color-text)',
                lineHeight: 1.2,
                letterSpacing: '-0.01em',
                margin: 0,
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
              }}
            >
              全流程智能招投标平台
            </p>
          </div>
        </div>
      </div>

      {/* Primary Workspace Link */}
      <div style={{ paddingTop: '10px', paddingBottom: '4px' }}>
        <NavLink
          to="/dashboard"
          className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
        >
          <LayoutDashboard size={16} style={{ flexShrink: 0 }} />
          <span>工作台</span>
        </NavLink>
      </div>

      {/* Bidding Pipeline Section */}
      <div style={{ padding: '12px 18px 6px' }}>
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

      <div style={{ position: 'relative', paddingBottom: '6px' }}>
        {pipelineSteps.map((step, idx) => {
          const stepAccess = workflowState.steps[idx];
          const isLast = idx === pipelineSteps.length - 1;
          const isActive = currentPath === step.path;
          const isCompleted = stepAccess.completed;
          const isLocked = !stepAccess.unlocked && !isActive;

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
                    : isCompleted
                      ? step.tint
                      : 'var(--color-surface-subtle)',
                  border: isActive
                    ? `1.5px solid ${step.color}`
                    : isCompleted
                      ? `1.5px solid ${step.color}`
                      : '1.5px solid var(--color-border-strong)',
                  color: isActive ? '#ffffff' : isCompleted ? step.color : 'var(--color-text-secondary)',
                  fontSize: '12px',
                  fontWeight: 600,
                  transition: 'all var(--transition-fast)',
                }}
              >
                {!isActive && isCompleted ? <Check size={13} strokeWidth={2.6} /> : <span>{step.step}</span>}
              </div>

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
                      fontWeight: isActive ? 600 : 500,
                      color: isLocked
                        ? 'var(--color-text-muted)'
                        : isActive
                          ? 'var(--color-text)'
                          : 'var(--color-text-body)',
                    }}
                  >
                    {step.label}
                  </span>
                  {isActive ? (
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
            </>
          );

          return (
            <div key={step.path} style={{ position: 'relative' }}>
              {!isLast && (
                <div
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: '32px',
                    top: '33px',
                    width: '2px',
                    height: '20px',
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
                  title={stepAccess.disabledReason}
                  className="bm-step-nav-item is-locked"
                >
                  {itemInner}
                </button>
              ) : (
                <NavLink
                  to={step.path}
                  title={step.desc}
                  className="bm-step-nav-item"
                  style={{
                    background: isActive ? step.tint : undefined,
                    color: isActive ? step.color : isCompleted ? 'var(--color-text)' : 'var(--color-text-body)',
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
          padding: '12px 18px 6px',
          marginTop: '6px',
          borderTop: '1px solid var(--color-surface-muted)',
        }}
      >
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
      </div>

      <div>
        {standaloneTools.map((item) => (
          <NavLink
            key={item.path}
            to={item.path}
            title={item.desc}
            className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
          >
            <item.icon size={16} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.label}
            </span>
          </NavLink>
        ))}
      </div>

      {/* Information & Administration */}
      <div
        style={{
          padding: '12px 18px 6px',
          marginTop: '8px',
          borderTop: '1px solid var(--color-surface-muted)',
        }}
      >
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
      </div>

      <div>
        {otherNavItems.map((item) => (
          <NavLink
            key={item.path}
            to={item.path}
            title={item.desc}
            className={({ isActive }) => `bm-nav-item${isActive ? ' is-active' : ''}`}
          >
            <item.icon size={16} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.label}
            </span>
          </NavLink>
        ))}
      </div>

      <div style={{ flex: 1 }} />

      <div
        style={{
          padding: '12px 16px',
          borderTop: '1px solid var(--color-surface-muted)',
          fontSize: '11px',
          color: 'var(--color-text-muted)',
          textAlign: 'center',
        }}
      >
        BidMaster Pro v0.1.0
      </div>
    </aside>
  );
}
