import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface PageHeaderProps {
  /** 页面标题（h2） */
  title: ReactNode;
  /** 标题下的一句话说明 */
  description?: ReactNode;
  /** 右侧操作区（使用说明、视角切换、主按钮等）；放不下时整组换到标题下方，不会把标题挤成竖排 */
  actions?: ReactNode;
  className?: string;
}

/**
 * 页面级页头：标题 + 副标题 + 右侧操作。
 * 标题区按 10rem 参与换行判断：手机上只有一两个小按钮（如“使用说明”）时与标题同一行，
 * 放不下时操作区整组换到标题下方；手机端标题 18px、桌面端 20px。
 */
export default function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <header className={cn('flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5', className)}>
      <div className="min-w-0 flex-[1_1_10rem]">
        <h2 className="text-xl font-bold tracking-tight text-foreground md:text-2xl">{title}</h2>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-2.5">{actions}</div>}
    </header>
  );
}
