import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { cn, focusRing } from '@/lib/utils';

/**
 * 按钮。基于 shadcn/ui button（new-york-v4），变体按本项目的按钮层级重新定义：
 * - primary：页面 / 区块唯一的主操作（实心主色）
 * - secondary：常规操作（白底描边，最常用）
 * - soft：与主色相关的次级操作（主色浅底）
 * - ghost：工具栏、行内的弱操作（无底色）
 * - chip：芯片式按钮（快捷填入的小标签、快捷入口、引用标签）：浅描边、无阴影，悬停时描边加深并浮起；
 *   内容较长需要换行时加 h-auto min-h-7.5 whitespace-normal text-left
 * - danger：删除等危险操作的入口（白底红字红描边）
 * - destructive：危险操作的最终确认（实心红）
 * - link：文字链接样式
 *
 * 尺寸：sm 在桌面端 30px、手机与触屏上自动放大到 36px（点击区域下限）；default 36px；lg 40px；
 * icon / icon-sm / icon-lg 为方形图标按钮；icon-xs 是紧贴文字的 20px 小图标，手机与触屏上用透明
 * 外扩把点击区域补到 36px。
 *
 * 尺寸覆盖约定（所有基础组件相同）：尺寸写成不带前缀的类，是桌面端的尺寸；手机（< md）与触屏（pointer: coarse，
 * 含平板）上的 36px 点击下限写成 max-md:min-h-9 pointer-coarse:min-h-9（icon-sm 另加 min-w）。所以调用方直接写
 * h-6、h-auto、size-6 就能改桌面尺寸，手机与触屏上仍不低于 36px、不会被盖掉。sm 在手机端的默认内边距是 12px
 * （max-md:px-3）；调用方写了不带前缀的 p- / px- / pl- / pr- 时两端都按调用方的值（如 -ml-1.5 px-1.5 这类贴边对齐的
 * 写法在手机端也成立）。确实要单独改手机端时写 max-md: 前缀的类。
 * 多行文字的按钮：h-auto min-h-7.5 whitespace-normal text-left（手机与触屏上自动不低于 36px）。
 * 键盘焦点：2px 主色实线（lib/utils 的 focusRing），鼠标点击不显示。
 *
 * 必须显式写 type="button"（表单里的提交按钮写 type="submit"），否则在 <form> 里会变成提交。
 * 用 className 覆盖悬停样式时要写成 hover:not-disabled:xxx（与内置类同一前缀才能正确覆盖）。
 */
const buttonVariants = cva(
  [
    'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent',
    'text-sm font-medium whitespace-nowrap select-none transition-[color,background-color,border-color,box-shadow]',
    'outline-none',
    focusRing,
    // 禁用态保留原生语义：不响应点击、点击也不会冒泡到外层（如整行可点的列表行）；悬停样式只在可用时生效
    'disabled:cursor-not-allowed disabled:opacity-55',
    'aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  ],
  {
    variants: {
      variant: {
        primary:
          'border-primary bg-primary font-semibold text-primary-foreground shadow-xs shadow-primary/20 hover:not-disabled:border-primary-strong hover:not-disabled:bg-primary-strong',
        secondary:
          'border-input bg-card text-body shadow-xs hover:not-disabled:border-muted-foreground/50 hover:not-disabled:bg-muted/50 hover:not-disabled:text-foreground',
        soft: 'border-primary-border bg-primary-soft text-primary hover:not-disabled:border-primary/40 hover:not-disabled:bg-primary-border/50 hover:not-disabled:text-primary-strong',
        ghost: 'bg-transparent text-muted-foreground hover:not-disabled:bg-muted hover:not-disabled:text-foreground',
        chip: 'border-border bg-card text-body hover:not-disabled:border-input hover:not-disabled:bg-muted/50 hover:not-disabled:text-foreground hover:not-disabled:shadow-xs',
        danger:
          'border-destructive-border bg-card text-destructive hover:not-disabled:border-destructive/60 hover:not-disabled:bg-destructive-soft hover:not-disabled:text-destructive-strong',
        destructive:
          'border-destructive bg-destructive font-semibold text-destructive-foreground shadow-xs hover:not-disabled:border-destructive-strong hover:not-disabled:bg-destructive-strong',
        link: 'border-0 bg-transparent text-primary underline-offset-4 hover:not-disabled:text-primary-strong hover:not-disabled:underline',
      },
      size: {
        default: 'h-9 px-3.5',
        sm: "h-7.5 gap-1 rounded-sm px-2.5 text-xs max-md:min-h-9 pointer-coarse:min-h-9 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-10 px-4.5 text-base font-semibold',
        icon: 'size-9',
        'icon-sm':
          "size-7.5 rounded-sm max-md:min-h-9 max-md:min-w-9 pointer-coarse:min-h-9 pointer-coarse:min-w-9 [&_svg:not([class*='size-'])]:size-3.5",
        'icon-lg': 'size-10',
        'icon-xs':
          "relative size-5 rounded-full after:absolute after:-inset-2 md:pointer-fine:after:hidden [&_svg:not([class*='size-'])]:size-3.5",
      },
    },
    // link 是行内文字：去掉尺寸带来的高度、内边距与手机 / 触屏高度下限（compoundVariants 排在尺寸类之后，合并时胜出）；
    // 独立成行、需要触屏点击区域的链接按钮自己加 max-md:min-h-9 pointer-coarse:min-h-9
    compoundVariants: [{ variant: 'link', className: 'h-auto px-0 max-md:min-h-0 pointer-coarse:min-h-0' }],
    defaultVariants: {
      variant: 'primary',
      size: 'default',
    },
  },
);

// 调用方自定义了水平内边距（不带前缀的 p- / px- / pl- / pr-）
const CUSTOM_PADDING = /(?:^|\s)p[xlr]?-/;

function Button({
  className,
  variant = 'primary',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot.Root : 'button';
  // sm 在手机端默认加宽到 12px 内边距；调用方自定义了内边距时两端都用调用方的值
  const smMobilePadding = size === 'sm' && variant !== 'link' && !CUSTOM_PADDING.test(className ?? '') && 'max-md:px-3';

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size }), smMobilePadding, className)}
      {...props}
    />
  );
}

export { Button, buttonVariants };
