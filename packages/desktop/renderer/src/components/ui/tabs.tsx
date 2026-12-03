import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Tabs as TabsPrimitive } from 'radix-ui';

import { useScrollFade } from '@/hooks/useScrollFade';
import { cn, focusRingInset } from '@/lib/utils';

/**
 * 页签（shadcn/ui tabs）：用于“视图切换”——每个页签对应一块内容（TabsContent）。
 * 只是挑一个取值（筛选条件、视角、模式）请用 ToggleGroup variant="segmented"，外观相同。
 *
 * 两种外观（TabsList 的 variant）：
 * - segmented（默认）：灰色槽里的分段按钮；
 * - underline：底部描线，用于页面级的二级导航。
 * size：default 桌面 30px / sm 桌面 26px，手机与触屏上不低于 36px。
 * 页签放不下时列表横向滚动（隐藏滚动条），被裁切的一侧渐隐提示还能滑，选中项自动滚进可视区。
 * 计数角标用 <TabsCount>，选中时自动变成主色。
 *
 * 受控用法：<Tabs value={tab} onValueChange={(v) => setTab(v as TabKey)}>。
 * - 一次用户操作只回调一次 onValueChange（见 Tabs 内的说明）。
 * - 键盘：方向键在页签间移动并立即切换（Radix 默认 activationMode="automatic"）。切换前会弹“未保存修改”
 *   确认等有副作用的页签用 activationMode="manual"：方向键只移动焦点，回车 / 空格才切换。
 * - 鼠标点击不留焦点环，键盘操作照常显示。
 * - 内容不在 TabsContent 里渲染（由外部状态决定显示什么）时直接省略 TabsContent：
 *   页签只在同一组 Tabs 里存在对应 TabsContent 时才输出 aria-controls，不会指向不存在的面板。
 */

/** 分段控件的槽与按钮样式，Tabs 与 ToggleGroup 共用 */
export const segmentedListClass =
  'group/segmented inline-flex w-fit max-w-full shrink-0 items-center gap-0.75 overflow-x-auto overflow-y-hidden rounded-md border border-border/85 bg-muted p-0.75 no-scrollbar scroll-fade-x';

// 尺寸约定同 Button：不带前缀的高度是桌面尺寸，手机（< md）与触屏上的 36px 下限写成 min-h，调用方普通类盖不掉
export const segmentedItemClass = [
  'group/segment inline-flex h-7.5 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-sm px-3 text-sm font-medium whitespace-nowrap text-body',
  'max-md:min-h-9 pointer-coarse:min-h-9 group-data-[size=sm]/segmented:h-6.5 group-data-[size=sm]/segmented:px-2.5 group-data-[size=sm]/segmented:text-xs',
  'transition-[color,background-color,box-shadow] outline-none select-none hover:bg-card/65 hover:text-foreground',
  focusRingInset,
  'disabled:cursor-not-allowed disabled:opacity-55',
  'data-[state=active]:bg-card data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-xs',
  'data-[state=on]:bg-card data-[state=on]:font-semibold data-[state=on]:text-foreground data-[state=on]:shadow-xs',
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
];

interface TabsPanels {
  values: ReadonlySet<string>;
  register: (value: string) => () => void;
}

const TabsPanelsContext = React.createContext<TabsPanels | null>(null);

function Tabs({
  className,
  orientation = 'horizontal',
  onValueChange,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Root>) {
  // 一次用户操作只回调一次：Radix 1.2 鼠标按下时先 focus() 页签（自动激活模式在 onFocus 里切换一次），
  // 再自己切换一次，两次都发生在受控 value 更新之前。同一轮同步代码里重复的同值调用只转发第一次。
  const pendingRef = React.useRef<string | null>(null);
  const handleValueChange = React.useCallback(
    (next: string) => {
      if (pendingRef.current === next) return;
      pendingRef.current = next;
      queueMicrotask(() => {
        pendingRef.current = null;
      });
      onValueChange?.(next);
    },
    [onValueChange],
  );

  // 已渲染的 TabsContent 的 value：TabsTrigger 据此决定是否输出 aria-controls
  const [panelValues, setPanelValues] = React.useState<ReadonlySet<string>>(() => new Set());
  const register = React.useCallback((value: string) => {
    setPanelValues((prev) => (prev.has(value) ? prev : new Set(prev).add(value)));
    return () =>
      setPanelValues((prev) => {
        if (!prev.has(value)) return prev;
        const next = new Set(prev);
        next.delete(value);
        return next;
      });
  }, []);
  const panels = React.useMemo<TabsPanels>(() => ({ values: panelValues, register }), [panelValues, register]);

  return (
    <TabsPanelsContext.Provider value={panels}>
      <TabsPrimitive.Root
        data-slot="tabs"
        data-orientation={orientation}
        orientation={orientation}
        onValueChange={handleValueChange}
        className={cn('group/tabs flex min-w-0 gap-3 data-[orientation=horizontal]:flex-col', className)}
        {...props}
      />
    </TabsPanelsContext.Provider>
  );
}

const tabsListVariants = cva('', {
  variants: {
    variant: {
      segmented: segmentedListClass,
      underline:
        'group/underline flex max-w-full items-end gap-1 overflow-x-auto overflow-y-hidden border-b no-scrollbar scroll-fade-x',
    },
  },
  defaultVariants: {
    variant: 'segmented',
  },
});

type TabsListVariant = NonNullable<VariantProps<typeof tabsListVariants>['variant']>;

const TabsListContext = React.createContext<TabsListVariant>('segmented');

function TabsList({
  className,
  variant = 'segmented',
  size = 'default',
  onMouseDown,
  ref,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof tabsListVariants> & { size?: 'default' | 'sm' }) {
  const resolved: TabsListVariant = variant ?? 'segmented';
  const scrollRef = useScrollFade(ref);
  return (
    <TabsListContext.Provider value={resolved}>
      <TabsPrimitive.List
        ref={scrollRef}
        data-slot="tabs-list"
        data-variant={resolved}
        data-size={size}
        data-scroll-fade=""
        className={cn(tabsListVariants({ variant: resolved }), className)}
        onMouseDown={(event) => {
          onMouseDown?.(event);
          // 鼠标按在页签上时，页签已在它自己的 mousedown 里被脚本聚焦（焦点事件早于这里）。Radix 的
          // RovingFocusGroup 接下来会把“这次是鼠标聚焦”的标记置位，却再没有焦点事件来清掉它，下一次用 Tab 进入
          // 页签组时焦点就停在列表容器上（没有焦点指示）。阻止默认行为让它跳过置位；页签已聚焦，不需要浏览器再聚焦。
          if (event.target instanceof Element && event.target.closest('[role="tab"]')) event.preventDefault();
        }}
        {...props}
      />
    </TabsListContext.Provider>
  );
}

const underlineTriggerClass = [
  'group/segment relative inline-flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 px-3.5 py-2 text-sm font-medium whitespace-nowrap text-muted-foreground',
  'transition-colors outline-none select-none hover:text-foreground focus-visible:rounded-sm',
  focusRingInset,
  'disabled:cursor-not-allowed disabled:opacity-55',
  'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-t-sm after:bg-transparent after:transition-colors',
  'data-[state=active]:font-semibold data-[state=active]:text-primary data-[state=active]:after:bg-primary',
  "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
];

function TabsTrigger({
  className,
  onMouseDown,
  'aria-controls': ariaControls,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = React.useContext(TabsListContext);
  const panels = React.useContext(TabsPanelsContext);
  // 没有对应 TabsContent 时显式置空，覆盖 Radix 默认指向内容面板的 aria-controls
  const controls = ariaControls !== undefined || !panels?.values.has(props.value) ? { 'aria-controls': ariaControls } : null;
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(variant === 'underline' ? underlineTriggerClass : segmentedItemClass, className)}
      onMouseDown={(event) => {
        onMouseDown?.(event);
        // Radix 在鼠标按下时用脚本 focus() 页签，Chrome 会把脚本聚焦判为 :focus-visible，鼠标点完留下焦点环。
        // 先以 focusVisible: false 聚焦，Radix 随后的 focus() 不再改变状态；键盘操作的焦点环不受影响
        if (!event.defaultPrevented && event.button === 0 && !event.ctrlKey && !props.disabled) {
          event.currentTarget.focus({ focusVisible: false });
        }
      }}
      {...props}
      {...controls}
    />
  );
}

function TabsContent({ className, value, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  const register = React.useContext(TabsPanelsContext)?.register;
  React.useLayoutEffect(() => register?.(value), [register, value]);
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      value={value}
      className={cn('min-w-0 flex-1 outline-none', className)}
      {...props}
    />
  );
}

/** 页签 / 分段按钮上的计数角标 */
function TabsCount({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="tabs-count"
      className={cn(
        'inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-muted-foreground/15 px-1.25 text-2xs font-semibold text-body tabular-nums transition-colors',
        'group-data-[state=active]/segment:bg-primary-soft group-data-[state=active]/segment:text-primary',
        'group-data-[state=on]/segment:bg-primary-soft group-data-[state=on]/segment:text-primary',
        className,
      )}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent, TabsCount, tabsListVariants };
