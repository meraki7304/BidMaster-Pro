import * as React from 'react';

import { cn, focusField } from '@/lib/utils';

/**
 * 单行输入框（shadcn/ui input）。
 * size：default 36px；sm 桌面 30px、手机与触屏 36px；lg 38px。
 * 尺寸类按 size 直接给出（不带 data-[size] 前缀），调用方写 h-7、px-1.5 这类普通类即可覆盖桌面尺寸；
 * sm 在手机与触屏上的 36px 下限写成 max-md:min-h-9 pointer-coarse:min-h-9，不会被普通类盖掉。
 * 手机端（< md）字号固定 16px，防止 iOS Safari 聚焦时自动放大页面；不要用 className 覆盖字号。
 * 带图标 / 清除按钮的搜索框请用 InputGroup。隐藏的 <input type="file"> 不需要替换。
 */
const INPUT_SIZE_CLASS = {
  default: 'h-9 px-3',
  sm: 'h-7.5 rounded-sm px-2.5 max-md:min-h-9 pointer-coarse:min-h-9 md:text-xs',
  lg: 'h-9.5 px-3.25 md:text-base',
} as const;

function Input({
  className,
  type,
  size = 'default',
  ...props
}: Omit<React.ComponentProps<'input'>, 'size'> & { size?: keyof typeof INPUT_SIZE_CLASS }) {
  return (
    <input
      type={type}
      data-slot="input"
      data-size={size}
      className={cn(
        'w-full min-w-0 rounded-md border border-input bg-card py-1 text-lg text-foreground shadow-xs md:text-sm',
        'transition-[color,border-color,box-shadow] outline-none selection:bg-primary selection:text-primary-foreground',
        'placeholder:text-muted-foreground hover:border-muted-foreground/50',
        focusField,
        'disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:hover:border-input',
        'aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
        'file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground',
        INPUT_SIZE_CLASS[size],
        className,
      )}
      {...props}
    />
  );
}

export { Input };
