import * as React from 'react';
import { Loader2Icon } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * 加载图标（shadcn/ui spinner）：替代 <Loader2 className="animate-spin" /> 与 style={{ animation: 'spin …' }}。
 * 尺寸用 size-* 类（默认 16px），颜色继承文字色。
 * 独立出现时读屏播报“加载中”；放在已有文字说明的按钮里时传 aria-hidden 避免重复播报。
 */
function Spinner({ className, ...props }: React.ComponentProps<'svg'>) {
  const hidden = props['aria-hidden'] === true || props['aria-hidden'] === 'true';
  return (
    <Loader2Icon
      role={hidden ? undefined : 'status'}
      aria-label={hidden ? undefined : '加载中'}
      className={cn('size-4 shrink-0 animate-spin', className)}
      {...props}
    />
  );
}

export { Spinner };
