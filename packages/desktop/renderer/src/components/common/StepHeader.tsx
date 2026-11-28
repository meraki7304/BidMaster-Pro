import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, ChevronRight } from 'lucide-react';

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
            const isCurrent = idx + 1 === step;
            const isPast = idx + 1 < step;

            return (
              <div key={s.path} style={{ display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  onClick={() => navigate(s.path)}
                  title={`前往第 ${idx + 1} 步：${s.fullLabel}`}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    height: '26px',
                    padding: '0 10px',
                    borderRadius: '999px',
                    border: 'none',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: isCurrent ? 600 : 500,
                    background: isCurrent ? 'var(--color-surface)' : 'transparent',
                    color: isCurrent
                      ? 'var(--color-text)'
                      : isPast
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
                      background: isCurrent ? s.color : isPast ? `${s.color}18` : 'var(--color-surface-muted)',
                      color: isCurrent ? '#ffffff' : isPast ? s.color : 'var(--color-text-muted)',
                      flexShrink: 0,
                    }}
                  >
                    {isPast ? <Check size={10} strokeWidth={2.8} /> : idx + 1}
                  </span>
                  <span>{s.label}</span>
                </button>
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
          <button
            type="button"
            onClick={() => navigate(nextPath)}
            className="bm-btn bm-btn-primary bm-btn-sm"
            style={{ height: '32px', padding: '0 13px', fontSize: '12.5px' }}
          >
            <span>{nextLabel}</span>
            <ArrowRight size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
