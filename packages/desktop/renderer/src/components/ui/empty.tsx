import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

/**
 * 空状态 / 加载中 / 加载失败的占位（shadcn/ui empty）：“图标块 + 标题 + 说明 + 按钮”。
 *
 *   <Empty>
 *     <EmptyHeader>
 *       <EmptyMedia variant="icon" tone="primary"><FolderOpen /></EmptyMedia>
 *       <EmptyTitle>还没有投标项目</EmptyTitle>
 *       <EmptyDescription>新建项目后即可上传招标文件开始编标</EmptyDescription>
 *     </EmptyHeader>
 *     <EmptyContent><Button …>创建第一个项目</Button></EmptyContent>
 *   </Empty>
 *
 * 上下内边距 36px（size="lg" 为 44px），可用 className 调整；需要虚线框时加 border border-dashed。
 */
function Empty({ className, size = 'default', ...props }: React.ComponentProps<'div'> & { size?: 'default' | 'lg' }) {
  return (
    <div
      data-slot="empty"
      data-size={size}
      className={cn(
        'flex min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-lg px-5 py-9 text-center text-balance data-[size=lg]:py-11',
        className,
      )}
      {...props}
    />
  );
}

function EmptyHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="empty-header" className={cn('flex max-w-md flex-col items-center gap-1 text-center', className)} {...props} />;
}

const emptyMediaVariants = cva('mb-2 flex shrink-0 items-center justify-center [&_svg]:pointer-events-none [&_svg]:shrink-0', {
  variants: {
    variant: {
      default: 'bg-transparent',
      icon: "size-11 rounded-lg [&_svg:not([class*='size-'])]:size-5",
    },
    tone: {
      neutral: '',
      primary: '',
      success: '',
      warning: '',
      danger: '',
    },
  },
  compoundVariants: [
    { variant: 'icon', tone: 'neutral', className: 'bg-muted text-muted-foreground' },
    { variant: 'icon', tone: 'primary', className: 'bg-primary-soft text-primary' },
    { variant: 'icon', tone: 'success', className: 'bg-success-soft text-success' },
    { variant: 'icon', tone: 'warning', className: 'bg-warning-soft text-warning' },
    { variant: 'icon', tone: 'danger', className: 'bg-destructive-soft text-destructive' },
    { variant: 'default', className: 'text-primary' },
  ],
  defaultVariants: {
    variant: 'default',
    tone: 'neutral',
  },
});

function EmptyMedia({ className, variant = 'default', tone = 'neutral', ...props }: React.ComponentProps<'div'> & VariantProps<typeof emptyMediaVariants>) {
  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      className={cn(emptyMediaVariants({ variant, tone, className }))}
      {...props}
    />
  );
}

function EmptyTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="empty-title" className={cn('text-base font-semibold text-foreground', className)} {...props} />;
}

function EmptyDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-description"
      className={cn(
        'text-sm leading-relaxed text-muted-foreground [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
        className,
      )}
      {...props}
    />
  );
}

function EmptyContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={cn('flex w-full max-w-md min-w-0 flex-wrap items-center justify-center gap-2.5 text-sm text-balance', className)}
      {...props}
    />
  );
}

export { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyContent, EmptyMedia };
