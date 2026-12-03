import * as React from 'react';
import { Slot } from 'radix-ui';

import { cn } from '@/lib/utils';

/**
 * 卡片。基于 shadcn/ui card。
 * 内边距由子块负责：CardHeader / CardContent / CardFooter 左右 16px（手机）/ 20px（md 起），
 * Card 本身上下 16 / 20px。size="sm" 为紧凑卡片（上下 12 / 14px）。
 * 不需要内边距的整块内容（如表格、列表铺满）直接放进 Card 并自行控制 className。
 * 需要语义标签时用 asChild：<Card asChild><section aria-label="…">…</section></Card>。
 */
function Card({
  className,
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'div'> & { size?: 'default' | 'sm'; asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'div';
  return (
    <Comp
      data-slot="card"
      data-size={size}
      className={cn(
        'group/card flex flex-col gap-4 rounded-lg border bg-card py-4 text-card-foreground shadow-xs md:py-5',
        'data-[size=sm]:gap-3 data-[size=sm]:py-3 md:data-[size=sm]:py-3.5',
        className,
      )}
      {...props}
    />
  );
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn(
        'grid auto-rows-min grid-rows-[auto_auto] items-start gap-1 px-4 md:px-5',
        'has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-action]:gap-x-3',
        '[.border-b]:pb-4 md:[.border-b]:pb-5',
        className,
      )}
      {...props}
    />
  );
}

function CardTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-title"
      className={cn('flex min-w-0 items-center gap-2 text-base font-semibold text-foreground', className)}
      {...props}
    />
  );
}

function CardDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-description"
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  );
}

function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-action"
      className={cn(
        'col-start-2 row-span-2 row-start-1 flex flex-wrap items-center gap-2 self-start justify-self-end',
        className,
      )}
      {...props}
    />
  );
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-content" className={cn('px-4 md:px-5', className)} {...props} />;
}

function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-footer"
      className={cn('flex items-center gap-2 px-4 md:px-5 [.border-t]:pt-4', className)}
      {...props}
    />
  );
}

export { Card, CardHeader, CardFooter, CardTitle, CardAction, CardDescription, CardContent };
