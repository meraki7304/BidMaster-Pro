import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, ChevronRight, Lock } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { getProjectWorkflowState } from '../../utils/workflow';
import Tooltip from './Tooltip';

export interface StepHeaderProps {
  step: number;
  title: string;
  subtitle: string;
  color: string;
  nextPath?: string;
  nextLabel?: string;
}

const pipelineSteps = [
  { path: '/interpret', label: '解读', fullLabel: '招标解读', color: '#2563eb' },
  { path: '/generate', label: '生成', fullLabel: '投标生成', color: '#059669' },
  { path: '/export', label: '导出', fullLabel: '标书导出', color: '#0f766e' },
];

export default function StepHeader({ step, title, subtitle, color, nextPath, nextLabel }: StepHeaderProps) {
  const navigate = useNavigate();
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
        overflow: 'hidden',
        padding: '14px 20px',
        marginBottom: '16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        flexWrap: 'wrap',
      }}
    >
      {/* Left 3px Semantic Accent Bar */}
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          bottom: 0,
          width: '3px',
          background: color,
        }}
      />

      {/* Left Title & Concise Subtitle */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: '1 1 320px', minWidth: 0 }}>
        <div
          style={{
            width: '34px',
            height: '34px',
            borderRadius: '9px',
            background: `${color}14`,
            border: `1px solid ${color}33`,
            color,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '15px',
            fontWeight: 700,
            flexShrink: 0,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {step}
        </div>

        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <h2
              style={{
                fontSize: '17px',
                fontWeight: 700,
                lineHeight: 1.3,
                color: 'var(--color-text)',
                margin: 0,
              }}
            >
              {title}
            </h2>
            <span
              style={{
                fontSize: '11px',
                lineHeight: 1,
                padding: '3px 7px',
                borderRadius: '999px',
                background: 'var(--color-surface-muted)',
                color: 'var(--color-text-secondary)',
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              步骤 {step}/3
            </span>
          </div>
          <p
            title={subtitle}
            style={{
              fontSize: '13px',
              lineHeight: 1.45,
              color: 'var(--color-text-secondary)',
              margin: '2px 0 0',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {subtitle}
          </p>
        </div>
      </div>

      {/* Right Clickable Stepper Capsule + Primary Next CTA */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0, flexWrap: 'wrap' }}>
        <nav
          aria-label="投标流程步骤"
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
                  title={`第 ${idx + 1} 步：${s.fullLabel}`}
                  content={
                    isLocked
                      ? `${stepAccess.disabledReason}（完成上一步后自动解锁）`
                      : isCurrent
                        ? `您当前正在「${s.fullLabel}」步骤中`
                        : `点击跳转到第 ${idx + 1} 步「${s.fullLabel}」`
                  }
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

        {nextPath && nextLabel && (
          <Tooltip
            title={nextLabel}
            content={
              isNextLocked
                ? `${nextAccess?.disabledReason || '请先完成当前步骤'}（完成后即可进入下一步）`
                : `当前步骤已就绪，点击进入「${nextLabel}」`
            }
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
