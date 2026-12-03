import * as React from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';

import { cn } from '@/lib/utils';

/**
 * 悬浮提示原语（shadcn/ui tooltip）。页面里请用 components/common/Tooltip 的封装：
 * 它处理了禁用按钮上的提示、触屏设备的点按入口等细节。
 * 注意 Radix Tooltip 在触屏上不会弹出，只靠它承载的信息必须另有入口。
 * - 延迟的默认值只写在这里的 TooltipProvider：悬停 400ms 后弹出；已有提示打开时或刚关闭的 300ms 内
 *   移到另一个触发元素，新提示立即弹出。个别需要更快的（如 InfoTip）在 Tooltip 上单独传 delayDuration。
 * - 获得焦点时只有键盘导航带来的焦点（:focus-visible）会打开提示；鼠标 / 触摸操作后
 *   弹窗、弹出层、菜单关闭时归还到触发元素上的焦点不打开（按 Esc 关闭时归还的焦点算键盘焦点，照常打开）。
 */
function TooltipProvider({
  delayDuration = 400,
  skipDelayDuration = 300,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      {...props}
    />
  );
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({ onFocus, ...props }: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onFocus={(event) => {
        onFocus?.(event);
        // Radix 在触发元素（含其内部元素）获得焦点时打开提示，onFocus 里 preventDefault 会跳过这一步。
        // 获得焦点的可能是触发元素里面的按钮（common/Tooltip 的外层 span），所以看 event.target
        if (!event.target.matches(':focus-visible')) event.preventDefault();
      }}
      {...props}
    />
  );
}

function TooltipContent({
  className,
  sideOffset = 6,
  collisionPadding = 10,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'pointer-events-none z-tooltip w-fit max-w-80 origin-(--radix-tooltip-content-transform-origin) rounded-md bg-foreground px-3 py-2 text-xs text-background shadow-lg select-none',
          'animate-in fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2',
          'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
          className,
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="z-tooltip size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
