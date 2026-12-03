import * as React from 'react';
import { CheckIcon, MinusIcon } from 'lucide-react';
import { Checkbox as CheckboxPrimitive } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 复选框（shadcn/ui checkbox）：替代原生 <input type="checkbox">。
 * 受控用法：checked={value} onCheckedChange={(v) => setValue(v === true)}
 * ——onCheckedChange 给的是 boolean | 'indeterminate'，不是事件。半选态传 checked="indeterminate"。
 * 必须配 <Label htmlFor> 或 aria-label；手机与触屏上用透明外扩把点击区域补到 36px。
 * 未勾选时的描边用 muted-foreground/85：在白底、浅灰底与各色提示条浅底上对比度都不低于 3:1（border-input 只有约 1.5:1）。
 * 禁用时整体半透明，已勾选的填充改为灰色（与禁用的输入框同一套，不再是淡蓝）。
 */
function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        'peer relative size-4 shrink-0 cursor-pointer rounded-xs border border-muted-foreground/85 bg-card shadow-xs transition-shadow outline-none',
        'after:absolute after:-inset-2.5 md:pointer-fine:after:hidden',
        focusRing,
        'disabled:cursor-not-allowed disabled:opacity-55 aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
        'data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground',
        'data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary data-[state=indeterminate]:text-primary-foreground',
        'disabled:data-[state=checked]:border-muted-foreground disabled:data-[state=checked]:bg-muted-foreground',
        'disabled:data-[state=indeterminate]:border-muted-foreground disabled:data-[state=indeterminate]:bg-muted-foreground',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="group/indicator grid place-content-center text-current transition-none"
      >
        <CheckIcon className="size-3.5 group-data-[state=indeterminate]/indicator:hidden" />
        <MinusIcon className="hidden size-3.5 group-data-[state=indeterminate]/indicator:block" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
