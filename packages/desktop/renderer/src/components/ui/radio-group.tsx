import * as React from 'react';
import { CircleIcon } from 'lucide-react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 单选组（shadcn/ui radio-group）：替代原生 <input type="radio">。
 * value / onValueChange 直接是字符串；每个 RadioGroupItem 配 <Label htmlFor>。
 * 按钮外观的单选（分段）用 ToggleGroup。未选中的描边与 Checkbox 相同（muted-foreground/85，各种底色上对比度 ≥ 3:1）；
 * 禁用时已选中的圆点改为灰色（同 Checkbox）。
 */
function RadioGroup({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return <RadioGroupPrimitive.Root data-slot="radio-group" className={cn('grid gap-3', className)} {...props} />;
}

function RadioGroupItem({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      className={cn(
        'relative aspect-square size-4 shrink-0 cursor-pointer rounded-full border border-muted-foreground/85 bg-card text-primary shadow-xs outline-none',
        'transition-[color,box-shadow] after:absolute after:-inset-2.5 md:pointer-fine:after:hidden',
        focusRing,
        'data-[state=checked]:border-primary',
        'disabled:cursor-not-allowed disabled:text-muted-foreground disabled:opacity-55 disabled:data-[state=checked]:border-muted-foreground',
        'aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
        className,
      )}
      {...props}
    >
      <RadioGroupPrimitive.Indicator data-slot="radio-group-indicator" className="relative flex items-center justify-center">
        <CircleIcon className="absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 fill-current" />
      </RadioGroupPrimitive.Indicator>
    </RadioGroupPrimitive.Item>
  );
}

export { RadioGroup, RadioGroupItem };
