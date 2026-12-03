import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 徽章 / 状态标签。基于 shadcn/ui badge，变体直接使用项目的 tone 词表
 * （neutral / primary / success / warning / danger），辅助函数返回的 tone 可以原样传入：
 *   <Badge variant={status.tone}>{status.label}</Badge>
 * 另有两个类别色 teal（导出 / 排版环节）、violet（AI / 图像类能力），只区分类别、不表达状态。
 *
 * 放项目名、文件名等长度不定的文字时，用 <span className="truncate"> 包住文字即可单行省略
 * （Badge 本身已限制 max-w-full）。徽章不裁切内容，里面的小图标按钮（icon-xs）的触屏点击外扩不会被截掉。
 * 可点击的徽章（跳转、筛选入口）用 BadgeButton。
 */
const badgeVariants = cva(
  [
    'inline-flex max-w-full shrink-0 items-center gap-1.5 rounded-full border font-medium whitespace-nowrap',
    "[&>svg]:pointer-events-none [&>svg]:shrink-0 [&>svg:not([class*='size-'])]:size-3",
  ],
  {
    variants: {
      variant: {
        // 浅底上的文字取加深一档（neutral 的加深档是 body），12px / 11px 字对比度均不低于 4.5:1
        neutral: 'border-border bg-muted text-body',
        primary: 'border-primary-border bg-primary-soft text-primary',
        success: 'border-success-border bg-success-soft text-success-strong',
        warning: 'border-warning-border bg-warning-soft text-warning-strong',
        danger: 'border-destructive-border bg-destructive-soft text-destructive-strong',
        teal: 'border-teal-border bg-teal-soft text-teal',
        violet: 'border-violet-border bg-violet-soft text-violet-strong',
      },
      size: {
        default: 'h-5.5 px-2 text-xs',
        sm: 'h-5 gap-1 px-1.5 text-2xs',
      },
    },
    defaultVariants: {
      variant: 'neutral',
      size: 'default',
    },
  },
);

function Badge({
  className,
  variant = 'neutral',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'span';

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant, size }), className)}
      {...props}
    />
  );
}

type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>['variant']>;

/** 可点击徽章的悬停态：保持徽章底色，文字加深一级；文字已是加深档的色调改为描边加深 */
const BADGE_BUTTON_HOVER: Record<BadgeVariant, string> = {
  neutral: 'hover:not-disabled:text-foreground',
  primary: 'hover:not-disabled:text-primary-strong',
  success: 'hover:not-disabled:border-success',
  warning: 'hover:not-disabled:border-warning',
  danger: 'hover:not-disabled:border-destructive',
  teal: 'hover:not-disabled:text-foreground',
  violet: 'hover:not-disabled:text-foreground',
};

/**
 * 可点击的徽章（跳转到某个页签、作为筛选入口等）：徽章外观的原生按钮，悬停时文字或描边加深一级，
 * 键盘聚焦有焦点环；视觉高度与普通徽章一致，手机与触屏上用透明外扩把点击区域补到约 36px 高
 * （与问号提示、复选框同一做法）。需要说明去向时外面包 common/Tooltip。
 *
 *   <BadgeButton variant="success" onClick={() => setActiveTab('scoring')}>评分 12 项</BadgeButton>
 */
function BadgeButton({
  className,
  variant = 'neutral',
  size = 'default',
  type = 'button',
  ...props
}: React.ComponentProps<'button'> & VariantProps<typeof badgeVariants>) {
  const resolved: BadgeVariant = variant ?? 'neutral';
  return (
    <button
      type={type}
      data-slot="badge"
      data-variant={resolved}
      className={cn(
        badgeVariants({ variant: resolved, size }),
        'relative cursor-pointer transition-colors outline-none',
        focusRing,
        'after:absolute after:-inset-x-1 after:-inset-y-2 md:pointer-fine:after:hidden',
        'disabled:cursor-not-allowed disabled:opacity-55',
        BADGE_BUTTON_HOVER[resolved],
        className,
      )}
      {...props}
    />
  );
}

/**
 * 徽章里的状态圆点。默认跟随徽章文字颜色；数据自带颜色时（如 getProjectDisplayStatus 的 dotColor，
 * 值是令牌引用 var(--…)）通过 color 传入。
 */
function BadgeDot({ className, color, style, ...props }: React.ComponentProps<'span'> & { color?: string }) {
  return (
    <span
      data-slot="badge-dot"
      aria-hidden="true"
      className={cn('size-1.5 shrink-0 rounded-full bg-current', className)}
      style={color ? { ...style, background: color } : style}
      {...props}
    />
  );
}

export { Badge, BadgeButton, BadgeDot, badgeVariants };
