import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/**
 * 页面根容器：纵向排列各区块，区块间距手机 14px / 桌面 20px，进入时轻微上浮（6px）淡入。
 */
export default function PageContainer({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-3.5 animate-in duration-240 fade-in-0 slide-in-from-bottom-[6px] md:gap-5',
        className,
      )}
      {...props}
    />
  );
}
