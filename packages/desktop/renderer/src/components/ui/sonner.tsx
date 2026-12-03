import * as React from 'react';
import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from 'lucide-react';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

/**
 * 全局轻提示宿主（shadcn/ui sonner）。已在 App 挂载一次，页面里直接：
 *   import { toast } from 'sonner';
 *   toast.success('已保存');  toast.info(…);  toast.warning(…, { duration: 8000 });  toast.error(…)
 * 位置在顶栏下方居中（原 NewsPage 手写 toast 的位置），可手动关闭；颜色取自状态令牌。
 * 页面内与某块内容相关的结果提示（原 setNotice）仍用内联 Alert，不要改成 toast。
 *
 * 与弹窗 / 抽屉同时出现时：Radix 模态层打开期间给 body 设 pointer-events: none，toaster 这里显式恢复为 auto，
 * 通知仍可点击；Dialog / Sheet 的“点外面关闭”用 isToastEvent 排除来自通知的点击，点通知不会关掉弹层。
 */
const Toaster = ({ style, ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="light"
      position="top-center"
      richColors
      closeButton
      containerAriaLabel="通知"
      duration={4500}
      offset={{ top: 'calc(var(--header-height) + 12px)' }}
      mobileOffset={{ top: 'calc(var(--header-height) + 8px + env(safe-area-inset-top, 0px))' }}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      toastOptions={{
        closeButtonAriaLabel: '关闭提示',
        // 关闭按钮视觉 20px，手机与触屏上用透明外扩把点击区域补到 36px
        classNames: { closeButton: 'after:absolute after:-inset-2 md:pointer-fine:after:hidden' },
      }}
      style={
        {
          zIndex: 'var(--z-index-toast)',
          pointerEvents: 'auto',
          '--width': 'min(560px, calc(100vw - 24px))',
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--success-bg': 'var(--success-soft)',
          '--success-text': 'var(--success-strong)',
          '--success-border': 'var(--success-border)',
          '--info-bg': 'var(--primary-soft)',
          '--info-text': 'var(--primary-strong)',
          '--info-border': 'var(--primary-border)',
          '--warning-bg': 'var(--warning-soft)',
          '--warning-text': 'var(--warning-strong)',
          '--warning-border': 'var(--warning-border)',
          '--error-bg': 'var(--destructive-soft)',
          '--error-text': 'var(--destructive-strong)',
          '--error-border': 'var(--destructive-border)',
          '--border-radius': 'var(--radius)',
          ...style,
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

/** Radix 的“点外面 / 焦点移到外面”事件是否来自通知（事件派发在被点中的元素上） */
function isToastEvent(event: Event): boolean {
  return event.target instanceof Element && event.target.closest('[data-sonner-toaster]') !== null;
}

export { Toaster, isToastEvent };
