import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { XIcon } from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';

import { Button } from '@/components/ui/button';
import { isToastEvent } from '@/components/ui/sonner';
import { useOpeningKeyGuard } from '@/hooks/useOpeningKeyGuard';
import { FocusOriginProvider, useReturnFocus } from '@/hooks/useReturnFocus';
import { cn } from '@/lib/utils';

/**
 * 居中弹窗。基于 shadcn/ui dialog。
 *
 * 标准结构（头 / 可滚动正文 / 尾）：
 *   <Dialog open={open} onOpenChange={setOpen}>
 *     <DialogContent size="default" dismissible={!saving}>
 *       <DialogHeader>
 *         <DialogTitle>标题</DialogTitle>
 *         <DialogDescription>副标题（可选）</DialogDescription>
 *       </DialogHeader>
 *       <DialogBody>正文，超出高度时只有这里滚动</DialogBody>
 *       <DialogFooter>按钮</DialogFooter>
 *     </DialogContent>
 *   </Dialog>
 *
 * - size：sm 400px · default 540px · lg 720px · xl 960px（桌面端，均不超过 94vw）；手机端统一为
 *   屏宽减 24px，高度不超过可视高度（100dvh 扣除安全区）。
 * - dismissible={false}：提交中 / 任务进行中禁止点遮罩、按 Esc 关闭，右上角关闭按钮同时禁用；
 *   页脚的“取消”按钮由调用方自行禁用。
 * - 必须有 DialogTitle（无可见标题时 <DialogTitle className="sr-only">），它是弹窗的可访问名称。
 * - 嵌套弹窗（弹窗里再开弹窗 / 确认框）时 Esc 只关闭最上层，由 Radix 保证。
 * - 受控打开（没有 DialogTrigger）时，关闭后焦点回到打开前的元素（见 hooks/useReturnFocus）；
 *   需要把焦点交给别处时，在 onCloseAutoFocus 里 preventDefault 后自行 focus()。
 * - 点通知（toast）不算“点在外面”，不会关闭弹窗；在回车 / 空格按下期间打开时，这次按键不会落到弹窗里
 *   （见 hooks/useOpeningKeyGuard）。
 */
function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  useOpeningKeyGuard(props.open);
  return (
    <FocusOriginProvider open={props.open}>
      <DialogPrimitive.Root data-slot="dialog" {...props} />
    </FocusOriginProvider>
  );
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />;
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />;
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        'fixed inset-0 z-modal bg-overlay',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
        className,
      )}
      {...props}
    />
  );
}

const dialogContentVariants = cva(
  [
    'group/dialog fixed top-1/2 left-1/2 z-modal flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden',
    'w-[calc(100vw-1.5rem)] max-h-[calc(100dvh-1.5rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))] md:max-h-[90dvh]',
    'rounded-lg border bg-card text-card-foreground shadow-xl outline-none duration-200',
    'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
    'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
  ],
  {
    variants: {
      size: {
        sm: 'md:w-[min(400px,94vw)]',
        default: 'md:w-[min(540px,94vw)]',
        lg: 'md:w-[min(720px,94vw)]',
        xl: 'md:w-[min(960px,94vw)]',
      },
    },
    defaultVariants: {
      size: 'default',
    },
  },
);

function DialogContent({
  className,
  children,
  size = 'default',
  showCloseButton = true,
  dismissible = true,
  closeLabel = '关闭弹窗',
  onEscapeKeyDown,
  onInteractOutside,
  onCloseAutoFocus,
  ref,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> &
  VariantProps<typeof dialogContentVariants> & {
    /** 右上角关闭按钮，默认显示 */
    showCloseButton?: boolean;
    /** false 时禁止点遮罩 / Esc 关闭（提交中、任务进行中） */
    dismissible?: boolean;
    closeLabel?: string;
  }) {
  const returnFocus = useReturnFocus(onCloseAutoFocus, ref);
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        data-close-button={showCloseButton ? '' : undefined}
        className={cn(dialogContentVariants({ size }), className)}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          if (!dismissible) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          onInteractOutside?.(event);
          if (!dismissible || isToastEvent(event)) event.preventDefault();
        }}
        onCloseAutoFocus={returnFocus.onCloseAutoFocus}
        {...props}
        ref={returnFocus.ref}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!dismissible}
              aria-label={closeLabel}
              className="absolute top-2.5 right-2.5 md:top-3 md:right-3.5"
            >
              <XIcon />
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        'flex shrink-0 flex-col gap-1 border-b bg-muted/50 px-4 py-3 text-left md:px-5 md:py-3.5',
        'group-data-[close-button]/dialog:pr-13 md:group-data-[close-button]/dialog:pr-14',
        className,
      )}
      {...props}
    />
  );
}

/** 弹窗正文：唯一的滚动区域 */
function DialogBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-body"
      className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5 md:px-5 md:py-4.5', className)}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-end gap-2 border-t bg-muted/50 px-4 py-3 md:px-5',
        className,
      )}
      {...props}
    />
  );
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-base leading-snug font-semibold text-foreground md:text-lg', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
};
