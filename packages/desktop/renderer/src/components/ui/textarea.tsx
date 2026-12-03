import * as React from 'react';

import { cn, focusField } from '@/lib/utils';

/**
 * 多行输入（shadcn/ui textarea）。默认最小高度 84px、可纵向拖拽调整，
 * 行数用 rows 控制。手机端字号 16px（防 iOS 聚焦缩放）。
 * 回车提交类的快捷键要判断 e.nativeEvent.isComposing，避免中文输入法选词时误触发。
 */
function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex min-h-21 w-full rounded-md border border-input bg-card px-3 py-2 text-lg leading-relaxed text-foreground shadow-xs md:text-sm',
        'resize-y transition-[color,border-color,box-shadow] outline-none placeholder:text-muted-foreground hover:border-muted-foreground/50',
        focusField,
        'disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:hover:border-input',
        'aria-invalid:border-destructive aria-invalid:focus-visible:outline-destructive',
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
