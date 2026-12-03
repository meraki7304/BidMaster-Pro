import * as React from 'react';
import { Switch as SwitchPrimitive } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 开关（shadcn/ui switch）。
 * checked / onCheckedChange(boolean)。default 40×22，sm 32×18。
 * 必须有可见标签（<Label htmlFor>）或 aria-label；手机与触屏上点击区域外扩到 36px 高。
 * 尺寸类不带前缀，调用方的 h-* / w-* 可以直接覆盖。
 * 关闭状态的描边与 Checkbox 相同（muted-foreground/85，各种底色上对比度 ≥ 3:1）。
 */
function Switch({
  className,
  size = 'default',
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: 'sm' | 'default';
}) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        'peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border p-0.5 shadow-xs transition-colors outline-none',
        'after:absolute after:-inset-y-2 after:-inset-x-1 md:pointer-fine:after:hidden',
        focusRing,
        'disabled:cursor-not-allowed disabled:opacity-55',
        size === 'sm' ? 'h-4.5 w-8' : 'h-5.5 w-10',
        'data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=unchecked]:border-muted-foreground/85 data-[state=unchecked]:bg-muted',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          'pointer-events-none block rounded-full bg-card shadow-sm ring-0 transition-transform',
          'group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3',
          'data-[state=unchecked]:translate-x-0 group-data-[size=default]/switch:data-[state=checked]:translate-x-4.5 group-data-[size=sm]/switch:data-[state=checked]:translate-x-3.5',
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
