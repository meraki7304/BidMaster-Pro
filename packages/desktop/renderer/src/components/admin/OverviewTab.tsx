import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Coins,
  FileText,
  FolderKanban,
  RefreshCw,
  TrendingUp,
  Users,
  Wallet,
} from 'lucide-react';
import {
  adminApi,
  getApiErrorMessage,
  type AdminOverviewRange,
  type AdminOverviewResponse,
} from '../../services/api';
import { ADMIN_PERMISSIONS, hasPermission, type AdminConsoleTabKey } from '../../utils/permissions';
import { useAppStore } from '../../stores/appStore';
import { useViewportBelow } from '../../hooks/useResponsive';
import { HorizontalShareBars, StageDistributionBars, TrendDualAxisChart } from './AdminCharts';
import {
  formatCompactNumber,
  formatCost,
  formatDateTime,
  formatDeadlineCountdown,
  formatExactNumber,
  formatWords,
} from './adminFormatters';
import KpiCard from '@/components/common/KpiCard';
import SectionHeader from '@/components/common/SectionHeader';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Empty } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn, focusRing } from '@/lib/utils';

interface OverviewTabProps {
  onJumpTab: (tab: AdminConsoleTabKey, opts?: { subTab?: string; projectId?: string }) => void;
}

// 可点击的卡片/行：补齐键盘操作（Enter / 空格）与按钮语义；不可点击时不附加任何交互属性
function clickableProps(onActivate?: () => void) {
  if (!onActivate) return {};
  return {
    role: 'button' as const,
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onActivate();
      }
    },
  };
}

const RANGE_OPTIONS: Array<{ value: AdminOverviewRange; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' },
];

export default function OverviewTab({ onJumpTab }: OverviewTabProps) {
  const isNarrowOverview = useViewportBelow(900);
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const [range, setRange] = useState<AdminOverviewRange>('30d');
  const [data, setData] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const canJumpUsage = hasPermission(user, ADMIN_PERMISSIONS.USAGE_READ, authRequired);
  const canJumpProjects = hasPermission(user, ADMIN_PERMISSIONS.PROJECTS_READ, authRequired);
  const canJumpMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);
  // 本地单机只有一个使用者，成员活跃度、成员排行这类团队指标没有意义
  const isTeamMode = authRequired;

  const loadOverview = useCallback(async (targetRange: AdminOverviewRange) => {
    setLoading(true);
    setError('');
    try {
      const res = await adminApi.getOverview(targetRange);
      setData(res.data);
    } catch (e) {
      setError(getApiErrorMessage(e, '加载数据总览失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(range);
  }, [range, loadOverview]);

  const kpi = data?.kpi;
  const membersActive = kpi?.members_active ?? kpi?.users_active ?? 0;
  const membersTotal = kpi?.members_total ?? kpi?.users_total ?? 0;
  const stages = data?.stage_distribution ?? data?.funnel ?? [];
  const deadlines = data?.upcoming_deadlines ?? [];
  const trendPoints = (data?.trend?.points || []).map((p) => ({
    date: p.date,
    tokens: p.tokens || 0,
    secondaryValue: p.projects_created || 0,
    cost: p.cost,
    projects_created: p.projects_created,
    active_users: isTeamMode ? p.active_users : undefined,
  }));

  return (
    <div className="flex flex-col gap-5">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <ToggleGroup
            type="single"
            variant="segmented"
            rovingFocus={false}
            aria-label="统计时间范围"
            value={range}
            onValueChange={(next) => {
              // 再次点击已选中项时 Radix 给出空值，统计范围始终保持一个取值
              if (next) setRange(next as AdminOverviewRange);
            }}
          >
            {RANGE_OPTIONS.map((opt) => (
              <ToggleGroupItem key={opt.value} value={opt.value}>
                {opt.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {data?.generated_at && (
            <span className="text-xs text-muted-foreground">更新于 {formatDateTime(data.generated_at, true)}</span>
          )}
        </div>

        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={() => void loadOverview(range)}
          disabled={loading}
        >
          <RefreshCw className={cn(loading && 'animate-spin')} />
          <span>刷新</span>
        </Button>
      </div>

      {error && (
        <Alert variant="danger">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
          <AlertAction>
            <Button variant="secondary" size="sm" type="button" onClick={() => void loadOverview(range)}>
              重试
            </Button>
          </AlertAction>
        </Alert>
      )}

      {loading && !data ? (
        <Card className="py-0 md:py-0">
          <Empty className="gap-2.5 px-5 py-18">
            <Spinner aria-hidden="true" className="size-6 text-primary" />
            <span className="text-sm text-muted-foreground">正在汇总团队数据总览...</span>
          </Empty>
        </Card>
      ) : (
        <>
          {/* KPI 卡：手机上两列排布 */}
          <div
            className={`grid grid-cols-2 lg:grid-cols-3 ${isTeamMode ? '2xl:grid-cols-6' : '2xl:grid-cols-5'} gap-3.5`}
          >
            {isTeamMode && (
              <KpiCard
                tone="primary"
                icon={<Users />}
                label="活跃 / 总成员"
                value={formatExactNumber(membersActive)}
                unit={`/ ${formatExactNumber(membersTotal)}`}
                meta="区间内有编写或调用行为"
                onClick={canJumpMembers ? () => onJumpTab('members') : undefined}
              />
            )}

            <KpiCard
              tone="success"
              icon={<FolderKanban />}
              label="进行中 / 总项目"
              value={formatExactNumber(kpi?.projects_in_progress)}
              unit={`/ ${formatExactNumber(kpi?.projects_total)}`}
              onClick={canJumpProjects ? () => onJumpTab('projects') : undefined}
            />

            <KpiCard
              tone="primary"
              icon={<CheckCircle2 />}
              label="本期新增项目"
              value={`+${formatExactNumber(kpi?.projects_new)}`}
              meta={`累计已完结 ${formatExactNumber(kpi?.projects_completed)} 个项目`}
              onClick={canJumpProjects ? () => onJumpTab('projects') : undefined}
            />

            <KpiCard
              tone="neutral"
              iconTone="teal"
              icon={<FileText />}
              label="产出总字数"
              value={formatWords(kpi?.words_total)}
            />

            <KpiCard
              tone="warning"
              icon={<Coins />}
              label="Token 总消耗"
              value={formatCompactNumber(kpi?.tokens_total)}
              onClick={canJumpUsage ? () => onJumpTab('usage') : undefined}
            />

            <KpiCard
              tone="success"
              iconTone="teal"
              icon={<Wallet />}
              label="参考总费用"
              value={formatCost(kpi?.cost_total, '未配置单价')}
              valueTone={kpi?.cost_total != null ? 'teal' : 'neutral'}
              meta={
                kpi?.cost_total == null
                  ? '可在「Token 用量」配置模型单价'
                  : (kpi?.unpriced_tokens || 0) > 0
                    ? `另有 ${formatCompactNumber(kpi?.unpriced_tokens)} Token 未定价`
                    : undefined
              }
              onClick={canJumpUsage ? () => onJumpTab('usage') : undefined}
            />
          </div>

          {/* Middle Row: Daily Trend + Stage Distribution */}
          <div
            className={cn('grid items-stretch gap-5', isNarrowOverview ? 'grid-cols-1' : 'grid-cols-[minmax(0,1.65fr)_minmax(300px,1fr)]')}
          >
            <Card asChild className="min-w-0">
              <section>
                <CardContent className="flex flex-col gap-3.5">
                  <SectionHeader
                    icon={<TrendingUp />}
                    title="每日 Token 与新建项目趋势"
                    actions={
                      canJumpUsage && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => onJumpTab('usage')}
                          className="text-primary hover:not-disabled:text-primary"
                        >
                          <span>用量明细</span>
                          <ArrowRight />
                        </Button>
                      )
                    }
                  />
                  <TrendDualAxisChart
                    points={trendPoints}
                    secondaryLabel="新建项目数"
                    secondaryFormat="number"
                    secondaryColor="var(--success)"
                  />
                </CardContent>
              </section>
            </Card>

            <Card asChild className="min-w-0">
              <section>
                <CardContent className="flex flex-col gap-3.5">
                  <SectionHeader
                    icon={<Activity />}
                    iconTone="success"
                    title="项目阶段分布"
                    actions={
                      canJumpProjects && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => onJumpTab('projects')}
                          className="text-primary hover:not-disabled:text-primary"
                        >
                          <span>全部项目</span>
                          <ArrowRight />
                        </Button>
                      )
                    }
                  />
                  <StageDistributionBars stages={stages} />
                </CardContent>
              </section>
            </Card>
          </div>

          {/* Bottom Row: Team Top 5 + Upcoming 7-Day Deadlines */}
          <div
            className={cn('grid gap-5', isNarrowOverview ? 'grid-cols-1' : 'grid-cols-[repeat(auto-fit,minmax(min(100%,360px),1fr))]')}
          >
            {/* Top 5 Members */}
            {isTeamMode && (
              <Card asChild className="min-w-0">
                <section>
                  <CardContent className="flex flex-col gap-3.5">
                    <SectionHeader
                      icon={<Users />}
                      title="成员产出与消耗排行 Top 5"
                      actions={
                        canJumpMembers && (
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() => onJumpTab('members')}
                            className="text-primary hover:not-disabled:text-primary"
                          >
                            <span>团队成员</span>
                            <ArrowRight />
                          </Button>
                        )
                      }
                    />
                    <HorizontalShareBars
                      emptyText="当前周期暂无成员产出记录"
                      items={(data?.top_members || []).map((m, idx) => ({
                        key: m.user_id || String(idx),
                        label: m.name || '未命名成员',
                        sublabel: `${m.projects} 项目 · ${formatWords(m.words)}`,
                        value: m.tokens || 0,
                        displayValue: `${formatCompactNumber(m.tokens)} Token`,
                        secondaryValue: m.cost != null ? formatCost(m.cost) : undefined,
                      }))}
                    />
                  </CardContent>
                </section>
              </Card>
            )}

            {/* Upcoming 7-Day Deadlines */}
            <Card asChild className="min-w-0">
              <section>
                <CardContent className="flex flex-col gap-3.5">
                  <SectionHeader
                    icon={<CalendarClock />}
                    iconTone="warning"
                    title="近期截标提醒"
                    titleExtra={<span className="text-xs text-muted-foreground">（7 天内截止）</span>}
                    actions={
                      canJumpProjects && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => onJumpTab('projects')}
                          className="text-primary hover:not-disabled:text-primary"
                        >
                          <span>查看全部</span>
                          <ArrowRight />
                        </Button>
                      )
                    }
                  />

                  {deadlines.length === 0 ? (
                    <Empty className="gap-0 rounded-lg border border-dashed bg-muted/50 px-4 py-8">
                      <CalendarClock className="mb-2 size-6 text-muted-foreground/50" />
                      <div className="text-sm font-medium text-muted-foreground">
                        近 7 天内暂无即将截标的在编项目
                      </div>
                      <div className="mt-1 text-xs text-muted-foreground">
                        项目完成招标解读并提取截标日期后将自动纳入提醒
                      </div>
                    </Empty>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {deadlines.map((item) => {
                        const countdown = formatDeadlineCountdown(item.days_left);
                        return (
                          <div
                            className={cn(
                              'flex items-center justify-between gap-3 rounded-md border bg-muted/50 px-3 py-2.5 transition-[background-color,border-color,box-shadow] outline-none',
                              canJumpProjects
                                ? cn('cursor-pointer hover:border-input hover:bg-muted', focusRing)
                                : 'cursor-default',
                            )}
                            key={item.project_id}
                            {...clickableProps(
                              canJumpProjects
                                ? () => onJumpTab('projects', { projectId: item.project_id })
                                : undefined,
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div
                                className="truncate text-sm font-semibold text-foreground"
                                title={item.name}
                              >
                                {item.name}
                              </div>
                              <div
                                className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground"
                              >
                                {item.owner_name && <span>负责人：{item.owner_name}</span>}
                                {item.procurement_unit && <span>· {item.procurement_unit}</span>}
                                {item.budget_display && <span>· {item.budget_display}</span>}
                              </div>
                            </div>

                            <div className="shrink-0 text-right">
                              {countdown && (
                                <Badge variant={countdown.tone}>
                                  {countdown.label}
                                </Badge>
                              )}
                              <div className="mt-1 text-2xs text-muted-foreground tabular-nums">
                                {item.bid_deadline_date || item.bid_deadline || '—'}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </section>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
