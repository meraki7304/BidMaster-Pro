import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, ChevronRight, Lock } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';
import { getProjectWorkflowState } from '../../utils/workflow';
import Tooltip from './Tooltip';
import PageHelpGuide, { type ModuleHelpKey } from './PageHelpGuide';

export interface StepHeaderProps {
  step: number;
  title: string;
  subtitle?: string;
  color: string;
  nextPath?: string;
  nextLabel?: string;
  /** 页头「使用说明」对应的帮助内容 */
  helpKey?: ModuleHelpKey;
}

const pipelineSteps = [
  { path: '/interpret', label: '解读', fullLabel: '招标解读', color: '#2563eb' },
  { path: '/generate', label: '生成', fullLabel: '投标生成', color: '#059669' },
  { path: '/export', label: '导出', fullLabel: '标书导出', color: '#0f766e' },
];

export default function StepHeader({ step, title, subtitle, color, nextPath, nextLabel, helpKey }: StepHeaderProps) {
  const navigate = useNavigate();
  const { isMobile } = useResponsive();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const workflowState = getProjectWorkflowState(currentProject);
  const nextAccess = nextPath ? workflowState.getStepByPath(nextPath) : null;
  const isNextLocked = Boolean(nextAccess && !nextAccess.unlocked);

  return (
    <div
      className="bm-card step-slide-in"
      style={{
        position: 'relative',
        // 左侧 3px 语义色条用内阴影绘制，可随卡片圆角裁切，同时不必设置 overflow:hidden 以免裁掉「使用说明」弹层
        boxShadow: `inset 3px 0 0 ${color}, var(--shadow-xs)`,
        padding: isMobile ? '12px 14px' : '14px 20px',
        marginBottom: isMobile ? '12px' : '16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: isMobile ? '10px' : '16px',
        flexWrap: 'wrap',
      }}
    >
      {/* 左侧：页面标题与一句话说明（当前处于第几步由右侧流程胶囊表示） */}
      <div style={{ flex: '1 1 240px', minWidth: 0 }}>
        <h2
          style={{
            fontSize: isMobile ? '15.5px' : '17px',
            fontWeight: 700,
            lineHeight: 1.3,
            color: 'var(--color-text)',
            margin: 0,
          }}
        >
          {title}
        </h2>
        {subtitle && (
          <p
            title={subtitle}
            style={{
              fontSize: isMobile ? '12px' : '13px',
              lineHeight: 1.45,
              color: 'var(--color-text-secondary)',
              margin: '2px 0 0',
              ...(isMobile
                ? {}
                : {
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }),
            }}
          >
            {subtitle}
          </p>
        )}
      </div>

      {/* 右侧：可点击的流程胶囊、使用说明与下一步主按钮 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: isMobile ? 'space-between' : 'flex-end',
          gap: isMobile ? '8px' : '10px',
          flexShrink: 0,
          flexWrap: 'wrap',
          width: isMobile ? '100%' : undefined,
          maxWidth: '100%',
        }}
      >
        <nav
          aria-label="投标流程步骤"
          className="bm-scroll-tabs"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '2px',
            padding: '3px',
            background: 'var(--color-surface-subtle)',
            border: '1px solid var(--color-border)',
            borderRadius: '999px',
          }}
        >
          {pipelineSteps.map((s, idx) => {
            const stepAccess = workflowState.steps[idx];
            const isCurrent = idx + 1 === step;
            const isCompleted = stepAccess.completed;
            const isLocked = !stepAccess.unlocked && !isCurrent;

            return (
              <div key={s.path} style={{ display: 'inline-flex', alignItems: 'center' }}>
                <Tooltip
                  disabled={!isLocked}
                  content={isLocked ? stepAccess.disabledReason : ''}
                >
                  <button
                    type="button"
                    disabled={isLocked}
                    onClick={() => {
                      if (!isLocked && !isCurrent) {
                        navigate(s.path);
                      }
                    }}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                      height: '26px',
                      padding: '0 10px',
                      borderRadius: '999px',
                      border: 'none',
                      cursor: isLocked ? 'not-allowed' : isCurrent ? 'default' : 'pointer',
                      opacity: isLocked ? 0.52 : 1,
                      fontSize: '12px',
                      fontWeight: isCurrent ? 600 : 500,
                      background: isCurrent ? 'var(--color-surface)' : 'transparent',
                      color: isCurrent
                        ? 'var(--color-text)'
                        : isCompleted
                          ? 'var(--color-text-body)'
                          : 'var(--color-text-secondary)',
                      boxShadow: isCurrent ? 'var(--shadow-xs)' : 'none',
                      transition: 'all var(--transition-fast)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span
                      style={{
                        width: '16px',
                        height: '16px',
                        borderRadius: '50%',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '11px',
                        fontWeight: 700,
                        background: isCurrent
                          ? s.color
                          : isCompleted
                            ? `${s.color}18`
                            : 'var(--color-surface-muted)',
                        color: isCurrent ? '#ffffff' : isCompleted ? s.color : 'var(--color-text-muted)',
                        flexShrink: 0,
                      }}
                    >
                      {!isCurrent && isCompleted ? <Check size={10} strokeWidth={2.8} /> : idx + 1}
                    </span>
                    <span>{s.label}</span>
                    {isLocked && <Lock size={10} color="var(--color-text-muted)" style={{ flexShrink: 0 }} />}
                  </button>
                </Tooltip>
                {idx < pipelineSteps.length - 1 && (
                  <ChevronRight
                    size={12}
                    color="var(--color-border-strong)"
                    style={{ flexShrink: 0, margin: '0 1px' }}
                  />
                )}
              </div>
            );
          })}
        </nav>

        {helpKey && <PageHelpGuide moduleKey={helpKey} />}

        {nextPath && nextLabel && (
          <Tooltip
            disabled={!isNextLocked}
            content={isNextLocked ? (nextAccess?.disabledReason || '请先完成当前步骤') : ''}
          >
            <button
              type="button"
              disabled={isNextLocked}
              onClick={() => {
                if (!isNextLocked) {
                  navigate(nextPath);
                }
              }}
              className="bm-btn bm-btn-primary bm-btn-sm"
              style={{
                height: '32px',
                padding: '0 13px',
                fontSize: '12.5px',
                cursor: isNextLocked ? 'not-allowed' : 'pointer',
              }}
            >
              <span>{nextLabel}</span>
              {isNextLocked ? <Lock size={12} /> : <ArrowRight size={13} />}
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
