import * as React from 'react';
import { type VariantProps } from 'class-variance-authority';
import { ToggleGroup as ToggleGroupPrimitive } from 'radix-ui';

import { segmentedItemClass, segmentedListClass } from '@/components/ui/tabs';
import { toggleVariants } from '@/components/ui/toggle';
import { useScrollFade } from '@/hooks/useScrollFade';
import { cn } from '@/lib/utils';

/**
 * 按钮组式的取值选择（shadcn/ui toggle-group）：筛选条件、视角、模式等“挑一个值”的场景。
 * 视图切换（每项对应一块内容）请用 Tabs。
 *
 * variant="segmented" 与 Tabs 的分段外观一致，放不下时横向滚动：被裁切的一侧渐隐提示还能滑，
 * 选中项自动滚进可视区；计数角标用 TabsCount。size="sm" 为桌面 26px（手机与触屏上不低于 36px）。
 * 外观（variant / size）只在 ToggleGroup 上设置，组内各项统一。
 *
 * 注意与原生按钮组的差异：
 * - type="single" 时再次点击已选中项会把值清空（onValueChange 收到 ''），筛选类场景必须忽略空值：
 *     onValueChange={(v) => { if (v) setFilter(v as Filter); }}
 * - Radix 默认 rovingFocus：整组只有一个 Tab 停靠点，用方向键在项间移动。需要保持
 *   “每项都能 Tab 到”的旧键盘行为时传 rovingFocus={false}。
 * - 单选组的语义是 radiogroup / radio（aria-checked），原 role="tablist" 的 aria-label 原样写在 ToggleGroup 上。
 */
type ToggleGroupVariant = 'default' | 'outline' | 'segmented';
type ToggleGroupSize = NonNullable<VariantProps<typeof toggleVariants>['size']>;

const ToggleGroupContext = React.createContext<{ variant: ToggleGroupVariant; size: ToggleGroupSize }>({
  variant: 'default',
  size: 'default',
});

function ToggleGroup({
  className,
  variant = 'default',
  size = 'default',
  ref,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Root> & {
  variant?: ToggleGroupVariant;
  size?: ToggleGroupSize;
}) {
  const scrollRef = useScrollFade(ref);
  const segmented = variant === 'segmented';
  return (
    <ToggleGroupPrimitive.Root
      ref={segmented ? scrollRef : ref}
      data-slot="toggle-group"
      data-variant={variant}
      data-size={size}
      data-scroll-fade={segmented ? '' : undefined}
      className={cn(
        segmented
          ? segmentedListClass
          : 'group/toggle-group flex w-fit items-center gap-1 rounded-md data-[variant=outline]:gap-0 data-[variant=outline]:shadow-xs',
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size }}>{children}</ToggleGroupContext.Provider>
    </ToggleGroupPrimitive.Root>
  );
}

function ToggleGroupItem({ className, children, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  const { variant, size } = React.useContext(ToggleGroupContext);

  if (variant === 'segmented') {
    return (
      <ToggleGroupPrimitive.Item data-slot="toggle-group-item" className={cn(segmentedItemClass, className)} {...props}>
        {children}
      </ToggleGroupPrimitive.Item>
    );
  }

  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      data-variant={variant}
      className={cn(
        toggleVariants({ variant, size }),
        'shrink-0 focus:z-raised focus-visible:z-raised',
        'data-[variant=outline]:rounded-none data-[variant=outline]:border-l-0 data-[variant=outline]:first:rounded-l-md data-[variant=outline]:first:border-l data-[variant=outline]:last:rounded-r-md',
        className,
      )}
      {...props}
    >
      {children}
    </ToggleGroupPrimitive.Item>
  );
}

export { ToggleGroup, ToggleGroupItem };
