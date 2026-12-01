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
  Loader2,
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
import { useResponsive } from '../../hooks/useResponsive';
import { HorizontalShareBars, StageDistributionBars, TrendDualAxisChart } from './AdminCharts';
import {
  formatCompactNumber,
  formatCost,
  formatDateTime,
  formatDeadlineCountdown,
  formatExactNumber,
  formatWords,
} from './adminFormatters';

interface OverviewTabProps {
  onJumpTab: (tab: AdminConsoleTabKey, opts?: { subTab?: string; projectId?: string }) => void;
}

const RANGE_OPTIONS: Array<{ value: AdminOverviewRange; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' },
];

export default function OverviewTab({ onJumpTab }: OverviewTabProps) {
  const { width } = useResponsive();
  const isNarrowOverview = width < 900;
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const [range, setRange] = useState<AdminOverviewRange>('30d');
  const [data, setData] = useState<AdminOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const canJumpUsage = hasPermission(user, ADMIN_PERMISSIONS.USAGE_READ, authRequired);
  const canJumpProjects = hasPermission(user, ADMIN_PERMISSIONS.PROJECTS_READ, authRequired);
  const canJumpMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);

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
    active_users: p.active_users,
  }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* Top Toolbar */}
      <div className="bm-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div className="bm-segmented" role="tablist" aria-label="统计时间范围">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={range === opt.value}
                onClick={() => setRange(opt.value)}
                className={`bm-segmented-item${range === opt.value ? ' is-active' : ''}`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {data?.generated_at && (
            <span className="bm-section-meta">更新于 {formatDateTime(data.generated_at, true)}</span>
          )}
        </div>

        <button
          type="button"
          onClick={() => void loadOverview(range)}
          disabled={loading}
          className="bm-btn bm-btn-secondary bm-btn-sm"
        >
          <RefreshCw size={13} style={loading ? { animation: 'spin 1s linear infinite' } : undefined} />
          <span>刷新</span>
        </button>
      </div>

      {error && (
        <div className="bm-callout bm-callout-danger" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
          <button type="button" onClick={() => void loadOverview(range)} className="bm-btn bm-btn-secondary bm-btn-sm">
            重试
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="bm-card bm-empty" style={{ padding: '72px 20px' }}>
          <Loader2 size={24} color="var(--color-primary)" className="animate-spin" style={{ marginBottom: '10px' }} />
          <span style={{ fontSize: '13px', color: 'var(--color-text-secondary)' }}>正在汇总团队数据总览...</span>
        </div>
      ) : (
        <>
          {/* 6 Crisp KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3.5">
            <div
              className={`bm-kpi-card bm-kpi-accent-primary${canJumpMembers ? ' is-interactive' : ''}`}
              onClick={canJumpMembers ? () => onJumpTab('members') : undefined}
            >
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">活跃 / 总成员</span>
                <span className="bm-kpi-icon" style={{ background: '#eff6ff', color: '#2563eb' }}>
                  <Users size={15} />
                </span>
              </div>
              <div className="bm-kpi-value">
                {formatExactNumber(membersActive)}
                <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-muted)' }}>
                  {' '}
                  / {formatExactNumber(membersTotal)}
                </span>
              </div>
              <div className="bm-kpi-meta">区间内有编写或调用行为</div>
            </div>

            <div
              className={`bm-kpi-card bm-kpi-accent-success${canJumpProjects ? ' is-interactive' : ''}`}
              onClick={canJumpProjects ? () => onJumpTab('projects') : undefined}
            >
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">进行中 / 总项目</span>
                <span className="bm-kpi-icon" style={{ background: '#ecfdf5', color: '#059669' }}>
                  <FolderKanban size={15} />
                </span>
              </div>
              <div className="bm-kpi-value">
                {formatExactNumber(kpi?.projects_in_progress)}
                <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-muted)' }}>
                  {' '}
                  / {formatExactNumber(kpi?.projects_total)}
                </span>
              </div>
              <div className="bm-kpi-meta">团队在编与历史标书总计</div>
            </div>

            <div
              className={`bm-kpi-card bm-kpi-accent-primary${canJumpProjects ? ' is-interactive' : ''}`}
              onClick={canJumpProjects ? () => onJumpTab('projects') : undefined}
            >
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">本期新增 / 完结</span>
                <span className="bm-kpi-icon" style={{ background: '#f0f9ff', color: '#0284c7' }}>
                  <CheckCircle2 size={15} />
                </span>
              </div>
              <div className="bm-kpi-value">+{formatExactNumber(kpi?.projects_new)}</div>
              <div className="bm-kpi-meta">累计已完结 {formatExactNumber(kpi?.projects_completed)} 个项目</div>
            </div>

            <div className="bm-kpi-card bm-kpi-accent-neutral">
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">产出总字数</span>
                <span className="bm-kpi-icon" style={{ background: '#f0fdfa', color: '#0f766e' }}>
                  <FileText size={15} />
                </span>
              </div>
              <div className="bm-kpi-value">{formatWords(kpi?.words_total)}</div>
              <div className="bm-kpi-meta">全团队已生成标书正文字数</div>
            </div>

            <div
              className={`bm-kpi-card bm-kpi-accent-warning${canJumpUsage ? ' is-interactive' : ''}`}
              onClick={canJumpUsage ? () => onJumpTab('usage') : undefined}
            >
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">Token 总消耗</span>
                <span className="bm-kpi-icon" style={{ background: '#fffbeb', color: '#d97706' }}>
                  <Coins size={15} />
                </span>
              </div>
              <div className="bm-kpi-value">{formatCompactNumber(kpi?.tokens_total)}</div>
              <div className="bm-kpi-meta">含解读、撰写、审查等全部环节</div>
            </div>

            <div
              className={`bm-kpi-card bm-kpi-accent-success${canJumpUsage ? ' is-interactive' : ''}`}
              onClick={canJumpUsage ? () => onJumpTab('usage') : undefined}
            >
              <div className="bm-kpi-head">
                <span className="bm-kpi-label">参考总费用</span>
                <span className="bm-kpi-icon" style={{ background: '#ecfdf5', color: '#0f766e' }}>
                  <Wallet size={15} />
                </span>
              </div>
              <div className="bm-kpi-value" style={{ color: kpi?.cost_total != null ? '#0f766e' : 'var(--color-text-secondary)' }}>
                {formatCost(kpi?.cost_total, '未配置单价')}
              </div>
              <div className="bm-kpi-meta">
                {kpi?.cost_total == null
                  ? '可在「Token 用量」配置模型单价'
                  : (kpi?.unpriced_tokens || 0) > 0
                    ? `按当前单价折算 · 含 ${formatCompactNumber(kpi?.unpriced_tokens)} 未定价`
                    : '按当前配置单价实时折算'}
              </div>
            </div>
          </div>

          {/* Middle Row: Daily Trend + Stage Distribution */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isNarrowOverview ? 'minmax(0, 1fr)' : 'minmax(0, 1.65fr) minmax(300px, 1fr)',
              gap: '18px',
              alignItems: 'stretch',
            }}
          >
            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <TrendingUp size={15} color="var(--color-primary)" />
                  <span>每日 Token 与新建项目趋势</span>
                </h3>
                {canJumpUsage && (
                  <button
                    type="button"
                    onClick={() => onJumpTab('usage')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ color: 'var(--color-primary)' }}
                  >
                    <span>用量明细</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
              <TrendDualAxisChart
                points={trendPoints}
                secondaryLabel="新建项目数"
                secondaryFormat="number"
                secondaryColor="#059669"
              />
            </section>

            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <Activity size={15} color="#059669" />
                  <span>项目阶段分布</span>
                </h3>
                {canJumpProjects && (
                  <button
                    type="button"
                    onClick={() => onJumpTab('projects')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ color: 'var(--color-primary)' }}
                  >
                    <span>全部项目</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
              <StageDistributionBars stages={stages} />
            </section>
          </div>

          {/* Bottom Row: Team Top 5 + Upcoming 7-Day Deadlines */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isNarrowOverview
                ? 'minmax(0, 1fr)'
                : 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))',
              gap: '18px',
            }}
          >
            {/* Top 5 Members */}
            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <Users size={15} color="var(--color-primary)" />
                  <span>成员产出与消耗排行 Top 5</span>
                </h3>
                {canJumpMembers && (
                  <button
                    type="button"
                    onClick={() => onJumpTab('members')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ color: 'var(--color-primary)' }}
                  >
                    <span>团队成员</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>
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
            </section>

            {/* Upcoming 7-Day Deadlines */}
            <section className="bm-card bm-card-pad" style={{ minWidth: 0 }}>
              <div className="bm-card-header">
                <h3 className="bm-section-title">
                  <CalendarClock size={15} color="#d97706" />
                  <span>近期截标提醒</span>
                  <span className="bm-section-meta" style={{ fontWeight: 400 }}>
                    （7 天内截止）
                  </span>
                </h3>
                {canJumpProjects && (
                  <button
                    type="button"
                    onClick={() => onJumpTab('projects')}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                    style={{ color: 'var(--color-primary)' }}
                  >
                    <span>查看全部</span>
                    <ArrowRight size={12} />
                  </button>
                )}
              </div>

              {deadlines.length === 0 ? (
                <div
                  className="bm-empty"
                  style={{
                    padding: '32px 16px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: '10px',
                    border: '1px dashed var(--color-border)',
                  }}
                >
                  <CalendarClock size={22} color="var(--color-border-strong)" style={{ marginBottom: '8px' }} />
                  <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>
                    近 7 天内暂无即将截标的在编项目
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '3px' }}>
                    项目完成招标解读并提取截标日期后将自动纳入提醒
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
                  {deadlines.map((item) => {
                    const countdown = formatDeadlineCountdown(item.days_left);
                    return (
                      <div
                        key={item.project_id}
                        onClick={
                          canJumpProjects
                            ? () => onJumpTab('projects', { projectId: item.project_id })
                            : undefined
                        }
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '12px',
                          padding: '10px 12px',
                          borderRadius: '9px',
                          border: '1px solid var(--color-border)',
                          background: 'var(--color-surface-subtle)',
                          cursor: canJumpProjects ? 'pointer' : 'default',
                          transition: 'border-color var(--transition-fast), background-color var(--transition-fast)',
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            style={{
                              fontSize: '13px',
                              fontWeight: 600,
                              color: 'var(--color-text)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={item.name}
                          >
                            {item.name}
                          </div>
                          <div
                            style={{
                              fontSize: '11.5px',
                              color: 'var(--color-text-secondary)',
                              marginTop: '3px',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '8px',
                              flexWrap: 'wrap',
                            }}
                          >
                            {item.owner_name && <span>负责人：{item.owner_name}</span>}
                            {item.procurement_unit && <span>· {item.procurement_unit}</span>}
                            {item.budget_display && <span>· {item.budget_display}</span>}
                          </div>
                        </div>

                        <div style={{ textAlign: 'right', flexShrink: 0 }}>
                          {countdown && (
                            <span className={`bm-badge bm-badge-${countdown.tone}`}>
                              {countdown.label}
                            </span>
                          )}
                          <div style={{ fontSize: '11px', color: 'var(--color-text-muted)', marginTop: '3px', fontVariantNumeric: 'tabular-nums' }}>
                            {item.bid_deadline_date || item.bid_deadline || '—'}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
