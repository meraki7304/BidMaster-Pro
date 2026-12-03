import type { ReactNode } from 'react';
import { toneText, type AccentTone } from '@/lib/tone';
import { cn } from '@/lib/utils';

export interface SectionHeaderProps {
  /** 区块标题 */
  title: ReactNode;
  /** 标题前的图标（lucide 图标元素，16px） */
  icon?: ReactNode;
  /** 图标颜色，默认 primary；警示类区块（如敏感信息专区）用 warning，结论类用 success 等 */
  iconTone?: AccentTone;
  /** 紧跟标题的内容（计数徽章、筛选页签等），与标题同一行，放不下时随标题一起换行 */
  titleExtra?: ReactNode;
  /** 标题下方的说明文字 */
  description?: ReactNode;
  /** 右侧操作区；容器窄到放不下“标题 + 操作”时整组换到下一行 */
  actions?: ReactNode;
  /** 标题行下方的状态标签行（数量不定的徽章），只在自己那一行换行，不会把操作按钮挤走 */
  meta?: ReactNode;
  /** 标题的标签层级，默认 h3 */
  as?: 'h2' | 'h3' | 'h4';
  className?: string;
  /** 操作区容器的额外类名，例如手机端让搜索框占满一行：max-md:w-full */
  actionsClassName?: string;
}

/**
 * 卡片 / 区块的标题行：图标 + 标题 + 说明 + 右侧操作，另可带一行状态标签（meta）。
 * 放在 CardHeader 里或任意容器顶部均可。
 */
export default function SectionHeader({
  title,
  icon,
  iconTone = 'primary',
  titleExtra,
  description,
  actions,
  meta,
  as: Heading = 'h3',
  className,
  actionsClassName,
}: SectionHeaderProps) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2.5">
        <div className="flex min-w-0 flex-[1_1_200px] flex-wrap items-center gap-x-2.5 gap-y-2">
          <Heading className="inline-flex min-w-0 items-center gap-2 text-base font-semibold text-foreground">
            {icon && <span className={cn('inline-flex shrink-0 [&>svg]:size-4', toneText[iconTone])}>{icon}</span>}
            <span className="min-w-0">{title}</span>
          </Heading>
          {titleExtra}
        </div>
        {actions && (
          <div className={cn('flex max-w-full flex-wrap items-center gap-2', actionsClassName)}>{actions}</div>
        )}
      </div>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
      {meta && <div className="flex min-w-0 flex-wrap items-center gap-1.5">{meta}</div>}
    </div>
  );
}
