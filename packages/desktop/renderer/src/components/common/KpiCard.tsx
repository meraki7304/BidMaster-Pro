import type { KeyboardEvent, ReactNode } from 'react';
import IconTile from '@/components/common/IconTile';
import { toneText, type AccentTone, type Tone } from '@/lib/tone';
import { cn, focusRing } from '@/lib/utils';

export interface KpiCardProps {
  /** 指标名称 */
  label: ReactNode;
  /** 主数值 */
  value: ReactNode;
  /** 紧跟主数值的小字（单位、“/ 总数”等） */
  unit?: ReactNode;
  /** 数值下方的补充说明 */
  meta?: ReactNode;
  /** 右上角图标（lucide 图标元素） */
  icon?: ReactNode;
  /** 图标底块色调，默认与 tone 相同 */
  iconTone?: AccentTone;
  /** 左侧强调色条，沿用 tone 词表；neutral 为灰色 */
  tone?: Tone;
  /** 主数值的颜色；默认为前景色，需要按结果着色（如有问题标红、费用用 teal）时传 tone */
  valueTone?: AccentTone;
  /** sm：主数值 18px（抽屉、窄栏里的紧凑指标）；默认 22px */
  size?: 'default' | 'sm';
  /** 右侧附加内容（如折算徽标），与指标区垂直居中；放不下时换到下方 */
  aside?: ReactNode;
  /** 传入后整张卡片可点击（键盘 Enter / 空格同样触发） */
  onClick?: () => void;
  className?: string;
  'aria-label'?: string;
}

const ACCENT_BAR: Record<Tone, string> = {
  neutral: 'before:bg-input',
  primary: 'before:bg-primary',
  success: 'before:bg-success',
  warning: 'before:bg-warning',
  danger: 'before:bg-destructive',
};

/**
 * 指标卡：指标名称 + 主数值（+ 单位）+ 补充说明，左侧色条表示色调，右上角可放图标。
 * 多张并排时外层用网格：grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4（3 列、5 列同理）。
 */
export default function KpiCard({
  label,
  value,
  unit,
  meta,
  icon,
  iconTone,
  tone = 'neutral',
  valueTone,
  size = 'default',
  aside,
  onClick,
  className,
  'aria-label': ariaLabel,
}: KpiCardProps) {
  const interactive = Boolean(onClick);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // 卡片里另有按钮时，按钮上的按键交给按钮自己处理
    if (!onClick || event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onClick();
    }
  };

  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs leading-snug font-medium text-muted-foreground">{label}</span>
        {icon && (
          <IconTile tone={iconTone ?? tone} size="sm">
            {icon}
          </IconTile>
        )}
      </div>
      <div
        className={cn(
          'font-bold tracking-tight tabular-nums',
          size === 'sm' ? 'text-xl' : 'text-3xl',
          valueTone ? toneText[valueTone] : 'text-foreground',
        )}
      >
        {value}
        {unit && <span className="ml-1 text-sm font-medium tracking-normal text-muted-foreground">{unit}</span>}
      </div>
      {meta && <div className="text-xs leading-snug text-muted-foreground">{meta}</div>}
    </>
  );

  return (
    <div
      data-slot="kpi-card"
      role={interactive ? 'button' : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={ariaLabel}
      onClick={onClick}
      onKeyDown={interactive ? handleKeyDown : undefined}
      className={cn(
        'relative flex w-full gap-1.5 overflow-hidden rounded-lg border bg-card px-4 py-3.5 text-left shadow-xs',
        aside ? 'flex-row flex-wrap items-center justify-between gap-2.5' : 'flex-col',
        'before:absolute before:inset-y-0 before:left-0 before:w-0.75',
        ACCENT_BAR[tone],
        interactive &&
          cn(
            'cursor-pointer transition-[border-color,box-shadow,background-color,translate] outline-none hover:-translate-y-px hover:border-input hover:shadow-sm',
            focusRing,
          ),
        className,
      )}
    >
      {aside ? (
        <>
          <div className="flex min-w-0 flex-col gap-1.5">{body}</div>
          {aside}
        </>
      ) : (
        body
      )}
    </div>
  );
}
