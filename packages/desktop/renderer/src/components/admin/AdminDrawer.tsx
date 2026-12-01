import { X } from 'lucide-react';
import { useResponsive } from '../../hooks/useResponsive';
import { useTopLayerEscape } from './useTopLayerEscape';

interface AdminDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  width?: string;
  onClose: () => void;
  headerExtra?: React.ReactNode;
  /** 操作结果提示：固定在底栏上方，不随正文滚动，保证抽屉内操作的成功/失败一定可见 */
  notice?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export default function AdminDrawer({
  open,
  title,
  subtitle,
  width = '640px',
  onClose,
  headerExtra,
  notice,
  children,
  footer,
}: AdminDrawerProps) {
  const { isMobile } = useResponsive();

  useTopLayerEscape(open, onClose);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 990,
        background: 'rgba(15, 23, 42, 0.36)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        className="bm-app-shell"
        style={{
          width: isMobile ? '100vw' : width,
          maxWidth: isMobile ? '100vw' : '94vw',
          height: '100dvh',
          background: 'var(--color-surface)',
          borderLeft: isMobile ? 'none' : '1px solid var(--color-border)',
          boxShadow: '-8px 0 32px rgba(15, 23, 42, 0.14)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: isMobile ? '13px 14px' : '16px 22px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface-subtle)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '12px',
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3
              style={{
                fontSize: isMobile ? '15px' : '16px',
                fontWeight: 700,
                color: 'var(--color-text)',
                margin: 0,
                lineHeight: 1.35,
              }}
            >
              {title}
            </h3>
            {subtitle && (
              <p style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)', margin: '4px 0 0' }}>
                {subtitle}
              </p>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
            {headerExtra}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭抽屉"
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              style={{ width: '30px', height: '30px' }}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div
          style={{
            padding: isMobile ? '14px' : '20px 22px',
            overflowY: 'auto',
            WebkitOverflowScrolling: 'touch',
            flex: 1,
            minHeight: 0,
          }}
        >
          {children}
        </div>

        {notice && (
          <div
            style={{
              padding: isMobile ? '10px 14px' : '10px 22px',
              borderTop: '1px solid var(--color-border)',
              flexShrink: 0,
            }}
          >
            {notice}
          </div>
        )}

        {footer && (
          <div
            style={{
              padding: isMobile
                ? '12px 14px calc(12px + env(safe-area-inset-bottom, 0px))'
                : '13px 22px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
