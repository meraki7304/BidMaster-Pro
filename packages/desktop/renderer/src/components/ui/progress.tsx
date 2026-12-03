import * as React from 'react';
import { Progress as ProgressPrimitive } from 'radix-ui';

import type { AccentTone } from '@/lib/tone';
import { cn } from '@/lib/utils';

/**
 * 进度条（shadcn/ui progress）：替代手写的“轨道 div + 宽度百分比 div”。
 * - value 为 0–100，超出范围的值按 0 / 100 处理（显示与读屏播报一致）；进度未知时传 null（NaN 同样视为未知，
 *   读屏报告为“进行中”），视觉上保留 indeterminateWidth（默认 12%）的一小段。
 * - tone 决定填充色与浅色轨道；track="muted" 时轨道改为中性灰（同一区域并排多条不同颜色的进度条时，
 *   轨道统一成灰色更整齐）；size：xs 4px（行内）· sm 6px · default 8px。
 * - 必须有可访问名称：aria-label 或 aria-labelledby。
 */
const TRACK: Record<AccentTone, string> = {
  neutral: 'bg-muted-foreground/15',
  primary: 'bg-primary/15',
  success: 'bg-success/15',
  warning: 'bg-warning/15',
  danger: 'bg-destructive/15',
  teal: 'bg-teal/15',
  violet: 'bg-violet/15',
};

const FILL: Record<AccentTone, string> = {
  neutral: 'bg-muted-foreground',
  primary: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  teal: 'bg-teal',
  violet: 'bg-violet',
};

const HEIGHT = { xs: 'h-1', sm: 'h-1.5', default: 'h-2' } as const;

function Progress({
  className,
  value,
  tone = 'primary',
  size = 'default',
  indeterminateWidth = 12,
  track = 'tone',
  ...props
}: React.ComponentProps<typeof ProgressPrimitive.Root> & {
  tone?: AccentTone;
  size?: keyof typeof HEIGHT;
  indeterminateWidth?: number;
  /** 轨道颜色：tone 为同色浅轨道（默认），muted 为中性灰 */
  track?: 'tone' | 'muted';
}) {
  const clamped = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
  const shown = clamped ?? indeterminateWidth;
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={clamped}
      className={cn('relative w-full overflow-hidden rounded-full', HEIGHT[size], track === 'muted' ? 'bg-muted' : TRACK[tone], className)}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn('h-full w-full rounded-full transition-transform duration-300 ease-out', FILL[tone])}
        style={{ transform: `translateX(-${100 - shown}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
