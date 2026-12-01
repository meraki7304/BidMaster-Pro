import { useEffect } from 'react';
import { X } from 'lucide-react';
import { useResponsive } from '../../hooks/useResponsive';

interface AdminModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  width?: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

export default function AdminModal({
  open,
  title,
  subtitle,
  width = '540px',
  onClose,
  children,
  footer,
}: AdminModalProps) {
  const { isMobile } = useResponsive();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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
        zIndex: 1000,
        background: 'rgba(15, 23, 42, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isMobile ? '12px' : '20px',
      }}
    >
      <div
        className="bm-card"
        style={{
          width: isMobile ? '100%' : width,
          maxWidth: isMobile ? 'calc(100vw - 24px)' : '94vw',
          maxHeight: '90dvh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <div
          style={{
            padding: isMobile ? '13px 15px' : '14px 20px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface-subtle)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '12px',
            flexShrink: 0,
          }}
        >
          <div style={{ minWidth: 0 }}>
            <h3 style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', margin: 0 }}>{title}</h3>
            {subtitle && (
              <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '3px 0 0' }}>{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ width: '28px', height: '28px', flexShrink: 0 }}
          >
            <X size={15} />
          </button>
        </div>

        <div style={{ padding: isMobile ? '14px 15px' : '18px 20px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
          {children}
        </div>

        {footer && (
          <div
            style={{
              padding: isMobile ? '11px 15px' : '12px 20px',
              borderTop: '1px solid var(--color-border)',
              background: 'var(--color-surface-subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: '8px',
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
