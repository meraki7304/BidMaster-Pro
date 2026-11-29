import { useEffect, useState } from 'react';
import { shouldShowCustomWindowControls } from '../../services/api';

interface WindowControlsProps {
  /** 控制按钮组高度，默认撑满父容器（如 Header 54px 或登录页 40px 拖拽条） */
  height?: string;
}

export default function WindowControls({ height = '100%' }: WindowControlsProps) {
  const visible = shouldShowCustomWindowControls();
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    const controls = window.electronAPI?.windowControls;
    if (!visible || !controls) return;

    let mounted = true;
    controls
      .isMaximized()
      .then((maximized) => {
        if (mounted) setIsMaximized(Boolean(maximized));
      })
      .catch(() => undefined);

    const unsubscribe = controls.onMaximizedChange((maximized) => {
      if (mounted) setIsMaximized(Boolean(maximized));
    });

    return () => {
      mounted = false;
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [visible]);

  if (!visible) {
    return null;
  }

  const handleMinimize = () => {
    void window.electronAPI?.windowControls?.minimize().catch(() => undefined);
  };

  const handleToggleMaximize = () => {
    void window.electronAPI?.windowControls
      ?.toggleMaximize()
      .then((res) => {
        if (res && typeof res.isMaximized === 'boolean') {
          setIsMaximized(res.isMaximized);
        }
      })
      .catch(() => undefined);
  };

  const handleClose = () => {
    void window.electronAPI?.windowControls?.close().catch(() => undefined);
  };

  return (
    <div
      className="bm-win-controls bm-titlebar-no-drag"
      style={{ height }}
      role="group"
      aria-label="窗口控制"
    >
      <button
        type="button"
        onClick={handleMinimize}
        className="bm-win-ctrl-btn"
        aria-label="最小化"
        title="最小化"
      >
        <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
          <line x1="1" y1="5.5" x2="10" y2="5.5" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>

      <button
        type="button"
        onClick={handleToggleMaximize}
        className="bm-win-ctrl-btn"
        aria-label={isMaximized ? '向下还原' : '最大化'}
        title={isMaximized ? '向下还原' : '最大化'}
      >
        {isMaximized ? (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <path
              d="M3.2 3.2V1.5H9.5V7.8H7.8"
              stroke="currentColor"
              strokeWidth="1.15"
              strokeLinejoin="miter"
            />
            <rect
              x="1.5"
              y="3.2"
              width="6.3"
              height="6.3"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none" aria-hidden="true">
            <rect
              x="1.5"
              y="1.5"
              width="8"
              height="8"
              stroke="currentColor"
              strokeWidth="1.15"
            />
          </svg>
        )}
      </button>

      <button
        type="button"
        onClick={handleClose}
        className="bm-win-ctrl-btn bm-win-ctrl-close"
        aria-label="关闭"
        title="关闭"
      >
        <svg width="11" height="11" viewBox="0 0 11 11" aria-hidden="true">
          <line x1="1.8" y1="1.8" x2="9.2" y2="9.2" stroke="currentColor" strokeWidth="1.25" />
          <line x1="9.2" y1="1.8" x2="1.8" y2="9.2" stroke="currentColor" strokeWidth="1.25" />
        </svg>
      </button>
    </div>
  );
}
