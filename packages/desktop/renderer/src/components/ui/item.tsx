import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';

import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';

/**
 * 列表行（shadcn/ui item）：“图标 + 标题 / 说明 + 右侧操作”的通用行。
 *
 *   <ItemGroup>
 *     <Item variant="outline" data-active={isActive || undefined}>
 *       <ItemMedia><IconTile tone="primary" size="lg"><FolderOpen /></IconTile></ItemMedia>
 *       <ItemContent>
 *         <ItemTitle>
 *           <ItemButton aria-current={isActive ? 'true' : undefined} onClick={() => select(id)}>名称</ItemButton>
 *         </ItemTitle>
 *         <ItemDescription>说明</ItemDescription>
 *       </ItemContent>
 *       <ItemActions>按钮</ItemActions>
 *     </Item>
 *   </ItemGroup>
 *
 * - ItemGroup 是 role="list"，里面的 Item 自动是 role="listitem"。
 * - 整行可点击：行的主操作写成 ItemButton（一般包住名称，它的文字就是按钮的可访问名称）。ItemButton 用伪元素把
 *   点击区域撑满整行；行内其他按钮、链接与它并列（叠在它上面、各自响应），不再嵌套在“可点的行”里。
 *   键盘：Tab 先到 ItemButton（Enter / 空格触发），再到行内按钮；ItemButton 获得键盘焦点时整行显示焦点环，
 *   悬停整行时显示悬停底色。行内按钮不需要再 stopPropagation（保留也无妨）。
 * - data-active 标记当前选中行（主色浅底 + 描边）。
 * - ItemActions 在手机上需要整行换到下方时加 className="max-md:basis-full"（见工作台项目列表）。
 */
const ItemGroupContext = React.createContext(false);

function ItemGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <ItemGroupContext.Provider value>
      <div role="list" data-slot="item-group" className={cn('group/item-group flex flex-col gap-2', className)} {...props} />
    </ItemGroupContext.Provider>
  );
}

function ItemSeparator({ className, ...props }: React.ComponentProps<typeof Separator>) {
  return <Separator data-slot="item-separator" orientation="horizontal" className={cn('my-0', className)} {...props} />;
}

// 行里有 ItemButton（整行可点）
const SELECTABLE = 'has-[[data-slot=item-button]]';

const itemVariants = cva(
  [
    'group/item relative flex flex-wrap items-center rounded-lg border border-transparent text-sm transition-[color,background-color,border-color,box-shadow] outline-none',
    `${SELECTABLE}:cursor-pointer [a]:cursor-pointer`,
    // ItemButton 获得键盘焦点时整行显示焦点环（同 lib/utils 的 focusRing）
    'has-[[data-slot=item-button]:focus-visible]:outline-2 has-[[data-slot=item-button]:focus-visible]:outline-solid has-[[data-slot=item-button]:focus-visible]:outline-offset-1 has-[[data-slot=item-button]:focus-visible]:outline-ring',
    // 行内其他可交互元素叠在 ItemButton 撑满整行的点击区域上面（悬浮提示的外层包装也算：禁用按钮的点击落在它上面）
    '[&_a:not([data-slot=item-button])]:relative [&_button:not([data-slot=item-button])]:relative [&_[data-tooltip-wrapper]]:relative',
    'data-[active=true]:border-primary-border data-[active=true]:bg-primary-soft/50 data-[active=true]:ring-1 data-[active=true]:ring-primary/10',
  ],
  {
    variants: {
      variant: {
        default: `bg-transparent ${SELECTABLE}:hover:bg-muted/50 [a]:hover:bg-muted/50`,
        outline: `border-border bg-card ${SELECTABLE}:not-data-[active=true]:hover:border-input ${SELECTABLE}:not-data-[active=true]:hover:bg-muted/50 [a]:hover:border-input [a]:hover:bg-muted/50`,
        muted: 'bg-muted/50',
      },
      size: {
        default: 'gap-2.5 px-3.25 py-3 md:gap-4 md:px-4 md:py-3.25',
        sm: 'gap-2.5 px-3 py-2.5',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Item({
  className,
  variant = 'default',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof itemVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : 'div';
  const inGroup = React.useContext(ItemGroupContext);
  return (
    <Comp
      role={inGroup ? 'listitem' : undefined}
      data-slot="item"
      data-variant={variant}
      data-size={size}
      className={cn(itemVariants({ variant, size }), className)}
      {...props}
    />
  );
}

/** 整行可点的列表行的主操作按钮：伪元素把点击区域撑满整行（见文件头说明） */
function ItemButton({ className, type = 'button', ...props }: React.ComponentProps<'button'>) {
  return (
    <button
      type={type}
      data-slot="item-button"
      className={cn(
        'min-w-0 cursor-pointer text-left outline-none after:absolute after:inset-0',
        className,
      )}
      {...props}
    />
  );
}

const itemMediaVariants = cva(
  'flex shrink-0 items-center justify-center gap-2 group-has-[[data-slot=item-description]]/item:self-start [&_svg]:pointer-events-none',
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        icon: "size-9 rounded-md [&_svg:not([class*='size-'])]:size-4",
        image: 'size-10 overflow-hidden rounded-md [&_img]:size-full [&_img]:object-cover',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

function ItemMedia({ className, variant = 'default', ...props }: React.ComponentProps<'div'> & VariantProps<typeof itemMediaVariants>) {
  return (
    <div
      data-slot="item-media"
      data-variant={variant}
      className={cn(itemMediaVariants({ variant }), className)}
      {...props}
    />
  );
}

function ItemContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="item-content"
      className={cn('flex min-w-0 flex-1 flex-col gap-0.5 [&+[data-slot=item-content]]:flex-none', className)}
      {...props}
    />
  );
}

function ItemTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="item-title"
      className={cn('flex min-w-0 items-center gap-2 text-base leading-snug font-semibold text-foreground', className)}
      {...props}
    />
  );
}

function ItemDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="item-description"
      className={cn(
        'line-clamp-2 text-xs leading-normal font-normal text-muted-foreground',
        '[&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
        className,
      )}
      {...props}
    />
  );
}

function ItemActions({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="item-actions" className={cn('flex flex-wrap items-center gap-2', className)} {...props} />;
}

function ItemHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="item-header" className={cn('flex basis-full items-center justify-between gap-2', className)} {...props} />;
}

function ItemFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="item-footer" className={cn('flex basis-full items-center justify-between gap-2', className)} {...props} />;
}

export {
  Item,
  ItemButton,
  ItemMedia,
  ItemContent,
  ItemActions,
  ItemGroup,
  ItemSeparator,
  ItemTitle,
  ItemDescription,
  ItemHeader,
  ItemFooter,
};
