import { useEffect, useState } from 'react';
import { shouldShowCustomWindowControls } from '../../services/api';
import Tooltip from '@/components/common/Tooltip';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

// Windows / Linux 无边框窗口的系统按钮：撑满所在标题栏的高度，方形无圆角，键盘焦点用内描边
const WIN_CTRL_BUTTON_CLASS =
  'h-full w-11 rounded-none px-0 text-muted-foreground focus-visible:-outline-offset-2 hover:not-disabled:bg-muted hover:not-disabled:text-foreground active:not-disabled:bg-border';

/** 自绘的窗口控制按钮组（最小化 / 最大化 / 关闭），高度跟随所在的拖拽条 */
export default function WindowControls() {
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
      className="bm-titlebar-no-drag flex shrink-0 items-stretch self-stretch"
      role="group"
      aria-label="窗口控制"
    >
      <Tooltip content="最小化" placement="bottom" wrapperClassName="items-stretch">
        <Button
          variant="ghost"
          type="button"
          onClick={handleMinimize}
          className={WIN_CTRL_BUTTON_CLASS}
          aria-label="最小化"
        >
          <svg className="size-2.75" viewBox="0 0 11 11" aria-hidden="true">
            <line x1="1" y1="5.5" x2="10" y2="5.5" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </Button>
      </Tooltip>

      <Tooltip content={isMaximized ? '向下还原' : '最大化'} placement="bottom" wrapperClassName="items-stretch">
        <Button
          variant="ghost"
          type="button"
          onClick={handleToggleMaximize}
          className={WIN_CTRL_BUTTON_CLASS}
          aria-label={isMaximized ? '向下还原' : '最大化'}
        >
          {isMaximized ? (
            <svg className="size-2.75" viewBox="0 0 11 11" fill="none" aria-hidden="true">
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
            <svg className="size-2.75" viewBox="0 0 11 11" fill="none" aria-hidden="true">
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
        </Button>
      </Tooltip>

      <Tooltip content="关闭" placement="bottom" wrapperClassName="items-stretch">
        <Button
          variant="ghost"
          type="button"
          onClick={handleClose}
          className={cn(
            WIN_CTRL_BUTTON_CLASS,
            'hover:not-disabled:bg-destructive hover:not-disabled:text-destructive-foreground active:not-disabled:bg-destructive-strong active:not-disabled:text-destructive-foreground',
          )}
          aria-label="关闭"
        >
          <svg className="size-2.75" viewBox="0 0 11 11" aria-hidden="true">
            <line x1="1.8" y1="1.8" x2="9.2" y2="9.2" stroke="currentColor" strokeWidth="1.25" />
            <line x1="9.2" y1="1.8" x2="1.8" y2="9.2" stroke="currentColor" strokeWidth="1.25" />
          </svg>
        </Button>
      </Tooltip>
    </div>
  );
}
