import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Toggle as TogglePrimitive } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 开关式按钮（shadcn/ui toggle），按下态 data-state="on"。成组的单选 / 多选用 ToggleGroup。
 * 尺寸约定同 Button：不带前缀的高度是桌面尺寸，sm 在手机与触屏上的 36px 下限写成 min-h / min-w。
 * 禁用态同 Button：半透明、指针显示禁止，点击不穿透到下面的元素。
 */
const toggleVariants = cva(
  [
    'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md text-sm font-medium whitespace-nowrap text-muted-foreground',
    'transition-[color,background-color,box-shadow] outline-none hover:not-disabled:bg-muted hover:not-disabled:text-foreground',
    focusRing,
    'disabled:cursor-not-allowed disabled:opacity-55',
    'data-[state=on]:bg-primary-soft data-[state=on]:text-primary-strong',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ],
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        outline: 'border border-input bg-card shadow-xs data-[state=on]:border-primary-border',
      },
      size: {
        default: 'h-9 min-w-9 px-2.5',
        sm: 'h-7.5 min-w-7.5 px-2 text-xs max-md:min-h-9 max-md:min-w-9 pointer-coarse:min-h-9 pointer-coarse:min-w-9',
        lg: 'h-10 min-w-10 px-3',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Toggle({
  className,
  variant,
  size,
  ...props
}: React.ComponentProps<typeof TogglePrimitive.Root> & VariantProps<typeof toggleVariants>) {
  return <TogglePrimitive.Root data-slot="toggle" className={cn(toggleVariants({ variant, size }), className)} {...props} />;
}

export { Toggle, toggleVariants };
