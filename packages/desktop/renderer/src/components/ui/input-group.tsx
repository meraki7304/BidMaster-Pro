import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

/**
 * 带附件的输入框（shadcn/ui input-group）：前后放图标、清除按钮、单位文字的输入框，如搜索框。
 *
 *   <InputGroup size="sm" className="md:w-58">
 *     <InputGroupAddon><Search /></InputGroupAddon>
 *     <InputGroupInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索…" />
 *     {q && (
 *       <InputGroupAddon align="inline-end">
 *         <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setQ('')}><X /></InputGroupButton>
 *       </InputGroupAddon>
 *     )}
 *   </InputGroup>
 *
 * size 与 Input 一致：default 36px，sm 桌面 30px / 手机与触屏 36px（下限为 max-md:min-h-9 pointer-coarse:min-h-9，
 * 普通类只改桌面）；手机端输入字号 16px。InputGroupButton 的尺寸约定相同：普通类是桌面尺寸，手机与触屏上的下限写在 min-*。
 */
function InputGroup({
  className,
  size = 'default',
  ...props
}: React.ComponentProps<'div'> & { size?: 'default' | 'sm' }) {
  return (
    <div
      data-slot="input-group"
      data-size={size}
      role="group"
      className={cn(
        'group/input-group relative flex w-full min-w-0 items-center rounded-md border border-input bg-card shadow-xs',
        'transition-[color,border-color,box-shadow] outline-none hover:border-muted-foreground/50',
        size === 'sm' ? 'h-7.5 rounded-sm max-md:min-h-9 pointer-coarse:min-h-9' : 'h-9',
        'has-[>textarea]:h-auto',
        // 附件位置
        'has-[>[data-align=inline-start]]:[&>input]:pl-1.5',
        'has-[>[data-align=inline-end]]:[&>input]:pr-1.5',
        'has-[>[data-align=block-start]]:h-auto has-[>[data-align=block-start]]:flex-col',
        'has-[>[data-align=block-end]]:h-auto has-[>[data-align=block-end]]:flex-col',
        // 聚焦与错误态
        // 焦点在里面的输入框上时整组显示输入类控件的焦点样式（同 lib/utils 的 focusField）
        'has-[[data-slot=input-group-control]:focus-visible]:border-ring has-[[data-slot=input-group-control]:focus-visible]:outline-1 has-[[data-slot=input-group-control]:focus-visible]:outline-solid has-[[data-slot=input-group-control]:focus-visible]:outline-ring',
        'has-[[data-slot][aria-invalid=true]]:border-destructive has-[[data-slot][aria-invalid=true]]:outline-destructive',
        'has-[[data-slot=input-group-control]:disabled]:bg-muted',
        className,
      )}
      {...props}
    />
  );
}

const inputGroupAddonVariants = cva(
  [
    'flex h-auto cursor-text items-center justify-center gap-1.5 text-sm text-muted-foreground select-none',
    'group-data-[disabled=true]/input-group:opacity-55',
    "[&>svg:not([class*='size-'])]:size-4 group-data-[size=sm]/input-group:[&>svg:not([class*='size-'])]:size-3.5",
  ],
  {
    variants: {
      align: {
        'inline-start': 'order-first pl-3 has-[>button]:ml-[-0.375rem] group-data-[size=sm]/input-group:pl-2.5',
        'inline-end': 'order-last pr-3 has-[>button]:mr-[-0.375rem] group-data-[size=sm]/input-group:pr-2.5',
        'block-start': 'order-first w-full justify-start px-3 pt-2.5 [.border-b]:pb-2.5',
        'block-end': 'order-last w-full justify-start px-3 pb-2.5 [.border-t]:pt-2.5',
      },
    },
    defaultVariants: {
      align: 'inline-start',
    },
  },
);

function InputGroupAddon({
  className,
  align = 'inline-start',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof inputGroupAddonVariants>) {
  return (
    <div
      role="group"
      data-slot="input-group-addon"
      data-align={align}
      className={cn(inputGroupAddonVariants({ align }), className)}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button')) return;
        event.currentTarget.parentElement?.querySelector<HTMLElement>('input, textarea')?.focus();
      }}
      {...props}
    />
  );
}

const inputGroupButtonVariants = cva('flex items-center gap-1.5 text-sm shadow-none', {
  variants: {
    size: {
      xs: "h-6 gap-1 rounded-sm px-2 text-xs max-md:min-h-8 pointer-coarse:min-h-8 [&>svg:not([class*='size-'])]:size-3.5",
      sm: 'h-8 gap-1.5 rounded-sm px-2.5',
      // 手机与触屏上 32px（输入框 36px 高放得下的最大值），透明外扩补足点击区域
      'icon-xs':
        "relative size-6 rounded-sm p-0 max-md:min-h-8 max-md:min-w-8 pointer-coarse:min-h-8 pointer-coarse:min-w-8 after:absolute after:-inset-1 md:pointer-fine:after:hidden [&>svg:not([class*='size-'])]:size-3.5",
      'icon-sm': 'size-8 rounded-sm p-0',
    },
  },
  defaultVariants: {
    size: 'xs',
  },
});

function InputGroupButton({
  className,
  type = 'button',
  variant = 'ghost',
  size = 'xs',
  ...props
}: Omit<React.ComponentProps<typeof Button>, 'size'> & VariantProps<typeof inputGroupButtonVariants>) {
  return (
    <Button
      type={type}
      data-size={size}
      variant={variant}
      className={cn(inputGroupButtonVariants({ size }), className)}
      {...props}
    />
  );
}

function InputGroupText({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4",
        className,
      )}
      {...props}
    />
  );
}

function InputGroupInput({ className, ...props }: Omit<React.ComponentProps<'input'>, 'size'>) {
  return (
    <Input
      data-slot="input-group-control"
      className={cn(
        'h-full flex-1 rounded-none border-0 bg-transparent shadow-none hover:border-0 focus-visible:outline-none focus-visible:outline-0 disabled:bg-transparent',
        'group-data-[size=sm]/input-group:px-2.5 md:group-data-[size=sm]/input-group:text-xs',
        className,
      )}
      {...props}
    />
  );
}

function InputGroupTextarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <Textarea
      data-slot="input-group-control"
      className={cn(
        'flex-1 resize-none rounded-none border-0 bg-transparent py-2.5 shadow-none hover:border-0 focus-visible:outline-none focus-visible:outline-0 disabled:bg-transparent',
        className,
      )}
      {...props}
    />
  );
}

export { InputGroup, InputGroupAddon, InputGroupButton, InputGroupText, InputGroupInput, InputGroupTextarea };
