import { useNavigate } from 'react-router-dom';
import { ArrowRight, Check, ChevronRight, Lock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAppStore } from '../../stores/appStore';
import { getProjectWorkflowState } from '../../utils/workflow';
import { toneSolidBg, type AccentTone } from '@/lib/tone';
import { cn } from '@/lib/utils';
import Tooltip from './Tooltip';
import PageHelpGuide, { type ModuleHelpKey } from './PageHelpGuide';

export interface StepHeaderProps {
  step: number;
  title: string;
  subtitle?: string;
  nextPath?: string;
  nextLabel?: string;
  /** 页头「使用说明」对应的帮助内容 */
  helpKey?: ModuleHelpKey;
}

const pipelineSteps: Array<{ path: string; label: string; tone: AccentTone }> = [
  { path: '/interpret', label: '解读', tone: 'primary' },
  { path: '/generate', label: '生成', tone: 'success' },
  { path: '/export', label: '导出', tone: 'teal' },
];

// 已完成环节的序号圆点：环节色的淡底 + 环节色数字（静态类名，供 Tailwind 扫描）
const COMPLETED_DOT: Partial<Record<AccentTone, string>> = {
  primary: 'bg-primary/10 text-primary',
  success: 'bg-success/10 text-success',
  teal: 'bg-teal/10 text-teal',
};

export default function StepHeader({ step, title, subtitle, nextPath, nextLabel, helpKey }: StepHeaderProps) {
  const navigate = useNavigate();
  const currentProjectId = useAppStore((s) => s.currentProjectId);
  const projects = useAppStore((s) => s.projects);
  const currentProject = projects.find((p) => p.id === currentProjectId) || null;
  const workflowState = getProjectWorkflowState(currentProject);
  const nextAccess = nextPath ? workflowState.getStepByPath(nextPath) : null;
  const isNextLocked = Boolean(nextAccess && !nextAccess.unlocked);
  const accentTone = pipelineSteps[Math.min(Math.max(step, 1), pipelineSteps.length) - 1].tone;

  return (
    <div className="relative mb-3 flex flex-wrap items-center justify-between gap-2.5 overflow-hidden rounded-lg border bg-card px-3.5 py-3 shadow-xs animate-in fade-in-0 slide-in-from-left-2 duration-200 md:mb-4 md:gap-4 md:px-5 md:py-3.5">
      {/* 左侧 3px 环节色条（按 step 取流程环节色：解读主色 / 生成绿色 / 导出青色） */}
      <span aria-hidden="true" className={cn('absolute inset-y-0 left-0 w-0.75', toneSolidBg[accentTone])} />

      {/* 左侧：页面标题与一句话说明（当前处于第几步由右侧流程胶囊表示）；手机端右上角留给「使用说明」 */}
      <div className={cn('min-w-0 flex-[1_1_240px]', helpKey && 'max-md:pr-24')}>
        <h2 className="text-lg font-bold text-foreground md:text-xl">{title}</h2>
        {subtitle && (
          <p title={subtitle} className="mt-0.5 text-xs text-muted-foreground md:truncate md:text-sm">
            {subtitle}
          </p>
        )}
      </div>

      {/* 右侧：可点击的流程胶囊、使用说明与下一步主按钮 */}
      <div className="flex max-w-full shrink-0 flex-wrap items-center justify-between gap-2 max-md:w-full md:justify-end md:gap-2.5">
        <nav
          aria-label="投标流程步骤"
          className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-full border bg-muted/50 p-0.75 no-scrollbar"
        >
          {pipelineSteps.map((s, idx) => {
            const stepAccess = workflowState.steps[idx];
            const isCurrent = idx + 1 === step;
            const isCompleted = stepAccess.completed;
            const isLocked = !stepAccess.unlocked && !isCurrent;

            return (
              <div key={s.path} className="inline-flex shrink-0 items-center">
                <Tooltip disabled={!isLocked} content={isLocked ? stepAccess.disabledReason : ''}>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={isLocked}
                    aria-current={isCurrent ? 'step' : undefined}
                    onClick={() => {
                      if (!isLocked && !isCurrent) {
                        navigate(s.path);
                      }
                    }}
                    className={cn(
                      'h-6.5 gap-1.25 rounded-full px-2.5 text-xs max-md:min-h-9 pointer-coarse:min-h-9',
                      isCurrent
                        ? 'cursor-default bg-card font-semibold text-foreground shadow-xs hover:not-disabled:bg-card'
                        : isCompleted
                          ? 'text-body'
                          : 'text-muted-foreground',
                    )}
                  >
                    <span
                      className={cn(
                        'inline-flex size-4 shrink-0 items-center justify-center rounded-full text-2xs font-bold',
                        isCurrent
                          ? cn(toneSolidBg[s.tone], 'text-primary-foreground')
                          : isCompleted
                            ? COMPLETED_DOT[s.tone]
                            : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {!isCurrent && isCompleted ? <Check className="size-2.5" strokeWidth={2.8} /> : idx + 1}
                    </span>
                    <span>{s.label}</span>
                    {isLocked && <Lock className="size-2.5 text-muted-foreground" />}
                  </Button>
                </Tooltip>
                {idx < pipelineSteps.length - 1 && (
                  <ChevronRight aria-hidden="true" className="mx-px size-3 shrink-0 text-muted-foreground/50" />
                )}
              </div>
            );
          })}
        </nav>

        {/* 手机端「使用说明」放到标题行右上角，流程胶囊与「下一步」同一行，不会单独掉成一行 */}
        {helpKey && (
          <div className="max-md:absolute max-md:top-2.5 max-md:right-2">
            <PageHelpGuide moduleKey={helpKey} />
          </div>
        )}

        {nextPath && nextLabel && (
          <Tooltip
            disabled={!isNextLocked}
            content={isNextLocked ? nextAccess?.disabledReason || '请先完成当前步骤' : ''}
            // 放不下与流程胶囊同一行时换到下一行并靠右
            wrapperClassName="ml-auto"
          >
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={isNextLocked}
              onClick={() => {
                if (!isNextLocked) {
                  navigate(nextPath);
                }
              }}
              className="h-8 px-3.25"
            >
              <span>{nextLabel}</span>
              {isNextLocked ? <Lock className="size-3" /> : <ArrowRight />}
            </Button>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
