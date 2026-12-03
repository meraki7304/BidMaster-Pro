import * as React from 'react';
import { Slider as SliderPrimitive } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 滑块（shadcn/ui slider）：替代原生 <input type="range">。
 * value / onValueChange 是数组（单值滑块取 v[0]）；拖动结束才需要提交的用 onValueCommit。
 * 必须传 aria-label（或用 aria-labelledby 关联可见标签）：Radix 把 role="slider" 放在拖动的圆点（Thumb）上，
 * 这两个属性由本组件转给每个圆点，不放在外层。触屏上圆点放大到 20px。
 */
function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby,
  ...props
}: React.ComponentProps<typeof SliderPrimitive.Root>) {
  const _values = React.useMemo(
    () => (Array.isArray(value) ? value : Array.isArray(defaultValue) ? defaultValue : [min, max]),
    [value, defaultValue, min, max],
  );

  return (
    <SliderPrimitive.Root
      data-slot="slider"
      defaultValue={defaultValue}
      value={value}
      min={min}
      max={max}
      className={cn(
        'relative flex w-full touch-none items-center py-2 select-none data-[disabled]:opacity-55',
        'data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col',
        className,
      )}
      {...props}
    >
      <SliderPrimitive.Track
        data-slot="slider-track"
        className="relative grow overflow-hidden rounded-full bg-muted data-[orientation=horizontal]:h-1.5 data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-1.5"
      >
        <SliderPrimitive.Range
          data-slot="slider-range"
          className="absolute bg-primary data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full"
        />
      </SliderPrimitive.Track>
      {Array.from({ length: _values.length }, (_, index) => (
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          key={index}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          className={cn(
            'block size-5 shrink-0 cursor-grab rounded-full border border-primary bg-card shadow-sm ring-ring/20 transition-[color,box-shadow] outline-none hover:ring-4 active:cursor-grabbing md:size-4',
            focusRing,
            'data-[disabled]:cursor-not-allowed data-[disabled]:hover:ring-0',
          )}
        />
      ))}
    </SliderPrimitive.Root>
  );
}

export { Slider };
