import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { XIcon } from 'lucide-react';
import { Dialog as SheetPrimitive } from 'radix-ui';

import { Button } from '@/components/ui/button';
import { isToastEvent } from '@/components/ui/sonner';
import { useOpeningKeyGuard } from '@/hooks/useOpeningKeyGuard';
import { FocusOriginProvider, useReturnFocus } from '@/hooks/useReturnFocus';
import { cn } from '@/lib/utils';

/**
 * 抽屉（详情抽屉、手机端导航抽屉、手机端的底部面板）。基于 shadcn/ui sheet。
 *
 *   <Sheet open={open} onOpenChange={setOpen}>
 *     <SheetContent side="right" size="default">
 *       <SheetHeader>
 *         <SheetTitle>标题</SheetTitle>
 *         <SheetDescription>副标题</SheetDescription>
 *         <SheetHeaderActions>标题栏右侧的额外按钮</SheetHeaderActions>
 *       </SheetHeader>
 *       <SheetBody>正文，只有这里滚动</SheetBody>
 *       <SheetNotice>操作结果提示：固定在底栏上方，不随正文滚动</SheetNotice>
 *       <SheetFooter>底栏按钮</SheetFooter>
 *     </SheetContent>
 *   </Sheet>
 *
 * - side：right（默认，详情抽屉）/ left（导航）/ bottom（手机端底部面板）/ top。
 * - 宽度：right 按 size 取 sm 400px · default 640px · lg 800px · xl 960px（均不超过 94vw），手机端（< md）占满全宽；
 *   left 宽 min(20rem, 85vw)，不看 size。两侧的宽度都写成不带前缀的类，调用方写 w-[268px]、w-[min(720px,94vw)]
 *   这类普通类即可覆盖（right 在手机端仍占满全宽）。
 * - 高度不超过可视高度，只有 SheetBody 滚动；底栏与底部面板自动留出 env(safe-area-inset-bottom)。
 * - dismissible={false} 同 Dialog：提交中禁止点遮罩 / Esc 关闭。嵌套时 Esc 只关最上层。
 * - 受控打开时，关闭后焦点回到打开前的元素（同 Dialog，见 hooks/useReturnFocus）。
 */
function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  useOpeningKeyGuard(props.open);
  return (
    <FocusOriginProvider open={props.open}>
      <SheetPrimitive.Root data-slot="sheet" {...props} />
    </FocusOriginProvider>
  );
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ ...props }: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        'fixed inset-0 z-modal bg-overlay',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
        className,
      )}
      {...props}
    />
  );
}

const sheetContentVariants = cva(
  [
    'group/sheet fixed z-modal flex flex-col overflow-hidden bg-card text-card-foreground shadow-xl outline-none',
    'transition ease-in-out data-[state=open]:animate-in data-[state=open]:duration-300 data-[state=closed]:animate-out data-[state=closed]:duration-200',
  ],
  {
    variants: {
      side: {
        right:
          'inset-y-0 right-0 max-md:w-full pt-[env(safe-area-inset-top,0px)] data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right md:border-l',
        left: 'inset-y-0 left-0 w-[min(20rem,85vw)] border-r pt-[env(safe-area-inset-top,0px)] data-[state=open]:slide-in-from-left data-[state=closed]:slide-out-to-left',
        top: 'inset-x-0 top-0 max-h-[90dvh] rounded-b-xl border-b pt-[env(safe-area-inset-top,0px)] data-[state=open]:slide-in-from-top data-[state=closed]:slide-out-to-top',
        bottom:
          'inset-x-0 bottom-0 max-h-[90dvh] rounded-t-xl border-t data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom',
      },
      size: {
        sm: '',
        default: '',
        lg: '',
        xl: '',
      },
    },
    compoundVariants: [
      { side: 'right', size: 'sm', className: 'w-[min(400px,94vw)]' },
      { side: 'right', size: 'default', className: 'w-[min(640px,94vw)]' },
      { side: 'right', size: 'lg', className: 'w-[min(800px,94vw)]' },
      { side: 'right', size: 'xl', className: 'w-[min(960px,94vw)]' },
    ],
    defaultVariants: {
      side: 'right',
      size: 'default',
    },
  },
);

function SheetContent({
  className,
  children,
  side = 'right',
  size = 'default',
  showCloseButton = true,
  dismissible = true,
  closeLabel = '关闭抽屉',
  onEscapeKeyDown,
  onInteractOutside,
  onCloseAutoFocus,
  ref,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> &
  VariantProps<typeof sheetContentVariants> & {
    showCloseButton?: boolean;
    dismissible?: boolean;
    closeLabel?: string;
  }) {
  const returnFocus = useReturnFocus(onCloseAutoFocus, ref);
  return (
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        data-side={side}
        data-close-button={showCloseButton ? '' : undefined}
        className={cn(sheetContentVariants({ side, size }), className)}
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
          <SheetPrimitive.Close asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!dismissible}
              aria-label={closeLabel}
              className="absolute top-[calc(0.625rem+env(safe-area-inset-top,0px))] right-2.5 md:top-[calc(0.875rem+env(safe-area-inset-top,0px))] md:right-4 group-data-[side=bottom]/sheet:top-2.5"
            >
              <XIcon />
            </Button>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-header"
      className={cn(
        'grid shrink-0 auto-rows-min items-start gap-x-3 gap-y-1 border-b bg-muted/50 px-3.5 py-3.5 text-left md:px-5.5 md:py-4',
        'has-data-[slot=sheet-header-actions]:grid-cols-[minmax(0,1fr)_auto]',
        'group-data-[close-button]/sheet:pr-13 md:group-data-[close-button]/sheet:pr-15',
        className,
      )}
      {...props}
    />
  );
}

/** 标题栏右侧（关闭按钮左边）的额外操作，如“刷新” */
function SheetHeaderActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-header-actions"
      className={cn('col-start-2 row-span-2 row-start-1 flex items-center gap-1.5 self-start', className)}
      {...props}
    />
  );
}

/** 抽屉正文：唯一的滚动区域；作为最后一个子元素时（没有底栏）自动留出底部安全区 */
function SheetBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-body"
      className={cn(
        'min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3.5 md:px-5.5 md:py-5',
        'last:pb-[calc(0.875rem+env(safe-area-inset-bottom,0px))] md:last:pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))]',
        className,
      )}
      {...props}
    />
  );
}

/** 固定在底栏上方的操作结果提示，不随正文滚动，保证抽屉内操作的成功 / 失败一定可见 */
function SheetNotice({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-notice"
      className={cn(
        'shrink-0 border-t px-3.5 py-2.5 md:px-5.5',
        'last:pb-[calc(0.625rem+env(safe-area-inset-bottom,0px))]',
        className,
      )}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t bg-muted/50 px-3.5 pt-3 md:px-5.5',
        'pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]',
        className,
      )}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn('min-w-0 text-base leading-snug font-semibold text-foreground md:text-lg', className)}
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn('min-w-0 text-xs text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetHeaderActions,
  SheetBody,
  SheetNotice,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
