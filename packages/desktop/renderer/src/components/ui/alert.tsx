import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { XIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/**
 * 页面内的提示条（左色条 + 浅底 + 图标 + 文字）。基于 shadcn/ui alert，变体使用项目 tone 词表，另加 info
 * （与 primary 同色，语义上表示“说明”）。
 *
 * 结构：可选的图标（直接作为第一个子元素）+ AlertTitle / AlertDescription + 可选 AlertAction + 可选 AlertClose。
 * AlertAction 放按钮：Alert 宽度 ≥ 32rem 时排在右侧，更窄（手机、窄卡片）时自动换到文字下方。
 *
 *   <Alert variant="warning">
 *     <TriangleAlert />
 *     <AlertDescription>还差一步即可启用 AI 编标……</AlertDescription>
 *     <AlertAction><Button size="sm">前往配置</Button></AlertAction>
 *   </Alert>
 *
 * - size="sm"：紧凑提示条（12px 字、14px 图标、更小的内边距），用于表单 / 卡片内部的保存、测试结果反馈。
 * - 可关闭：直接放 <AlertClose onClick={…} />（读屏名称默认“关闭提示”，可传 aria-label 改）。它固定在右上，
 *   任何宽度下都与文字同一行；同时有 AlertAction 时排在操作区之后。
 * - layout="stacked"：复合提示条（标题行带按钮，下面是明细列表、复选框等多块内容），子元素自上而下排列：
 *
 *   <Alert variant="danger" layout="stacked">
 *     <AlertHeader>
 *       <AlertTitle><ShieldAlert /><span>暗标泄密预警：…</span></AlertTitle>
 *       <Button size="sm">前往修改</Button>
 *     </AlertHeader>
 *     <div className="flex flex-col gap-1 text-xs">…明细…</div>
 *   </Alert>
 *
 * 默认不带 role（常驻的说明性提示）。动态出现的错误提示加 role="alert"（读屏立即播报），
 * 动态出现的成功 / 进度结果加 role="status"。
 */
const alertVariants = cva(
  [
    'group/alert @container/alert relative grid w-full grid-cols-[0_1fr] items-start gap-x-0 gap-y-1 rounded-md border border-l-3 px-3.5 py-2.5 text-sm leading-normal',
    'has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-2.5',
    '[&>svg]:size-4 [&>svg]:translate-y-0.5 [&>svg]:text-current',
    // 带操作按钮且操作排在右侧时，图标、文字、按钮整体垂直居中。
    // 容器查询只对后代生效，所以写在子元素上（*: / [&>svg]:）
    'has-[>[data-slot=alert-action]]:*:@lg/alert:self-center has-[>[data-slot=alert-action]]:[&>svg]:@lg/alert:translate-y-0',
    // 带关闭按钮时图标、文字与关闭按钮垂直居中；没有图标时（列间距为 0）给关闭按钮留出与文字的间距
    'has-[>[data-slot=alert-close]]:items-center has-[>[data-slot=alert-close]]:[&>svg]:translate-y-0',
    '[&>[data-slot=alert-close]]:ml-2 has-[>svg]:[&>[data-slot=alert-close]]:ml-0',
  ],
  {
    variants: {
      variant: {
        neutral: 'border-border border-l-input bg-muted/50 text-body',
        info: 'border-primary-border border-l-primary bg-primary-soft text-primary-strong',
        primary: 'border-primary-border border-l-primary bg-primary-soft text-primary-strong',
        success: 'border-success-border border-l-success bg-success-soft text-success-strong',
        warning: 'border-warning-border border-l-warning bg-warning-soft text-warning-strong',
        danger: 'border-destructive-border border-l-destructive bg-destructive-soft text-destructive-strong',
      },
      size: {
        default: '',
        sm: 'px-3 py-2 text-xs has-[>svg]:grid-cols-[0.875rem_1fr] has-[>svg]:gap-x-2 [&>svg]:size-3.5',
      },
      layout: {
        default: '',
        stacked: 'flex flex-col items-stretch gap-2',
      },
    },
    defaultVariants: {
      variant: 'info',
      size: 'default',
      layout: 'default',
    },
  },
);

function Alert({
  className,
  variant,
  size,
  layout,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-variant={variant ?? 'info'}
      className={cn(alertVariants({ variant, size, layout }), className)}
      {...props}
    />
  );
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn('col-start-2 min-w-0 font-semibold', className)}
      {...props}
    />
  );
}

function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn('col-start-2 min-w-0 break-words [&_p]:leading-relaxed', className)}
      {...props}
    />
  );
}

/** 提示条右侧（窄时为下方）的操作区 */
function AlertAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        'col-start-2 mt-1.5 flex flex-wrap items-center gap-2',
        // 宽时排在右侧并与文字垂直居中：只有描述或只有标题时占 1 行，标题 + 描述时跨 2 行
        '@lg/alert:col-start-3 @lg/alert:row-start-1 @lg/alert:mt-0 @lg/alert:self-center @lg/alert:justify-self-end @lg/alert:pl-3',
        '@lg/alert:group-has-[>[data-slot=alert-title]~[data-slot=alert-description]]/alert:row-[1/span_2]',
        className,
      )}
      {...props}
    />
  );
}

/**
 * 复合提示条（Alert layout="stacked"）的标题行：AlertTitle 占满左侧（标题里的图标与文字同一行），
 * 其余子元素（按钮、按钮组）排在右侧；放不下时右侧整组换到标题下方。标题文字用 <span> 包住。
 */
function AlertHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-header"
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-3 gap-y-2',
        '*:data-[slot=alert-title]:flex *:data-[slot=alert-title]:min-w-0 *:data-[slot=alert-title]:flex-[1_1_15rem] *:data-[slot=alert-title]:items-center *:data-[slot=alert-title]:gap-1.5',
        "[&>[data-slot=alert-title]>svg]:shrink-0 [&>[data-slot=alert-title]>svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

/**
 * 提示条的关闭按钮（图标按钮，颜色跟随提示条文字）。直接放在 Alert 里时固定在右上、与文字同一行；
 * 同时有 AlertAction 时宽屏排在操作区之后。也可以放进 AlertAction / AlertHeader 与其他按钮并排。
 * 读屏名称默认“关闭提示”，用 aria-label 区分具体内容（如“关闭导出提示”）；
 * tooltip 为桌面端悬停 / 键盘聚焦时的说明（如“暂时收起”）。
 */
function AlertClose({
  className,
  'aria-label': ariaLabel = '关闭提示',
  tooltip,
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'variant' | 'size' | 'children'> & { tooltip?: React.ReactNode }) {
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-slot="alert-close"
      aria-label={ariaLabel}
      className={cn(
        'col-start-3 row-start-1 size-6 text-inherit',
        'hover:not-disabled:bg-card/60 hover:not-disabled:text-inherit',
        '@lg/alert:group-has-[>[data-slot=alert-action]]/alert:col-start-4',
        className,
      )}
      {...props}
    >
      <XIcon />
    </Button>
  );
  if (!tooltip) return button;
  // 提示的触发元素就是按钮本身（asChild），按钮仍是 Alert 网格的直接子元素
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}

export { Alert, AlertTitle, AlertDescription, AlertAction, AlertHeader, AlertClose, alertVariants };
