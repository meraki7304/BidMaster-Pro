import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Coins,
  Download,
  FolderKanban,
  Info,
  ListFilter,
  Loader2,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  TrendingUp,
  Wallet,
  X,
} from 'lucide-react';
import {
  adminApi,
  getApiErrorMessage,
  type AdminMemberItem,
  type AdminModelPriceItem,
  type AdminModelPriceUpsertItem,
  type AdminUsageGroupBy,
  type AdminUsageLogItem,
  type AdminUsageSummaryItem,
  type AdminUsageSummaryResponse,
} from '../../services/api';
import { useAppStore } from '../../stores/appStore';
import { useResponsive } from '../../hooks/useResponsive';
import { ADMIN_PERMISSIONS, hasPermission } from '../../utils/permissions';
import AdminDrawer from './AdminDrawer';
import { TrendDualAxisChart } from './AdminCharts';
import {
  CAPABILITY_LABELS,
  SCENE_LABELS,
  downloadBlobAsFile,
  formatCompactNumber,
  formatCost,
  formatDateTime,
  formatExactNumber,
  formatLatencyMs,
  formatPercent,
  getDateRangeStrings,
  getSceneLabel,
} from './adminFormatters';

const DIMENSION_TABS: Array<{ value: Exclude<AdminUsageGroupBy, 'day'>; label: string }> = [
  { value: 'user', label: '按成员' },
  { value: 'project', label: '按项目' },
  { value: 'scene', label: '按业务环节' },
  { value: 'model', label: '按模型' },
];

interface PriceDraftRow {
  provider_id: string;
  provider_name: string;
  model: string;
  capability: string;
  calls: number;
  last_used_at?: string | null;
  input_price_per_mtok: string;
  output_price_per_mtok: string;
  image_price: string;
}

function parseNullablePrice(raw: string): { valid: boolean; value: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) {
    return { valid: false, value: null };
  }
  return { valid: true, value: n };
}

export default function UsageTab() {
  const { isMobile } = useResponsive();
  const user = useAppStore((s) => s.user);
  const authRequired = useAppStore((s) => s.authRequired);

  const canEditPricing = hasPermission(user, 'settings.llm', authRequired);
  const canReadMembers = hasPermission(user, ADMIN_PERMISSIONS.MEMBERS_READ, authRequired);

  const initialRange = useMemo(() => getDateRangeStrings(30), []);
  const [fromDate, setFromDate] = useState(initialRange.from);
  const [toDate, setToDate] = useState(initialRange.to);
  const [activePreset, setActivePreset] = useState<number | null>(30);

  const [groupBy, setGroupBy] = useState<Exclude<AdminUsageGroupBy, 'day'>>('user');
  const [summaryData, setSummaryData] = useState<AdminUsageSummaryResponse | null>(null);
  const [dailyItems, setDailyItems] = useState<AdminUsageSummaryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);

  // Collapsible call logs
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [logs, setLogs] = useState<AdminUsageLogItem[]>([]);
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsPage, setLogsPage] = useState(1);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState('');
  const [logUserId, setLogUserId] = useState('');
  const [logScene, setLogScene] = useState('');
  const [logCapability, setLogCapability] = useState('');
  const [logModel, setLogModel] = useState('');
  const [members, setMembers] = useState<AdminMemberItem[]>([]);

  // Right slide-over Model Pricing Drawer
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingLoading, setPricingLoading] = useState(false);
  const [pricingSaving, setPricingSaving] = useState(false);
  const [pricingError, setPricingError] = useState('');
  const [pricingCurrency, setPricingCurrency] = useState('CNY');
  const [priceDrafts, setPriceDrafts] = useState<PriceDraftRow[]>([]);

  useEffect(() => {
    if (!canReadMembers) return;
    adminApi
      .listMembers({ page: 1, page_size: 100 })
      .then((res) => setMembers(res.data.items || []))
      .catch(() => undefined);
  }, [canReadMembers]);

  const loadUsageOverview = useCallback(async () => {
    if (fromDate && toDate && fromDate > toDate) {
      setError('开始日期不能晚于结束日期，请调整时间范围');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [dimRes, dayRes] = await Promise.all([
        adminApi.getUsageSummary({
          from: fromDate || undefined,
          to: toDate || undefined,
          group_by: groupBy,
          limit: 50,
        }),
        adminApi.getUsageSummary({
          from: fromDate || undefined,
          to: toDate || undefined,
          group_by: 'day',
          limit: 90,
        }),
      ]);
      setSummaryData(dimRes.data);
      setDailyItems(dayRes.data.items || []);
    } catch (e) {
      setError(getApiErrorMessage(e, '加载 Token 用量数据失败'));
    } finally {
      setLoading(false);
    }
  }, [fromDate, toDate, groupBy]);

  useEffect(() => {
    void loadUsageOverview();
  }, [loadUsageOverview]);

  const loadLogs = useCallback(async () => {
    if (fromDate && toDate && fromDate > toDate) {
      setLogsError('开始日期不能晚于结束日期，请调整时间范围');
      return;
    }
    setLogsLoading(true);
    setLogsError('');
    try {
      const res = await adminApi.getUsageLogs({
        from: fromDate || undefined,
        to: toDate || undefined,
        user_id: logUserId || undefined,
        scene: logScene || undefined,
        capability: logCapability || undefined,
        model: logModel.trim() || undefined,
        page: logsPage,
        page_size: 20,
      });
      setLogs(res.data.items || []);
      setLogsTotal(res.data.total || 0);
    } catch (e) {
      setLogsError(getApiErrorMessage(e, '加载调用明细流水失败'));
    } finally {
      setLogsLoading(false);
    }
  }, [fromDate, toDate, logUserId, logScene, logCapability, logModel, logsPage]);

  useEffect(() => {
    if (logsExpanded) {
      void loadLogs();
    }
  }, [logsExpanded, loadLogs]);

  const openPricingDrawer = useCallback(async () => {
    setPricingOpen(true);
    setPricingLoading(true);
    setPricingError('');
    try {
      const res = await adminApi.getUsagePricing();
      setPricingCurrency(res.data.currency || 'CNY');
      const rows: PriceDraftRow[] = (res.data.items || []).map((item: AdminModelPriceItem) => ({
        provider_id: item.provider_id || '',
        provider_name: item.provider_name || item.provider_id || '默认供应商',
        model: item.model || '',
        capability: item.capability || 'llm',
        calls: item.calls || 0,
        last_used_at: item.last_used_at,
        input_price_per_mtok: item.input_price_per_mtok != null ? String(item.input_price_per_mtok) : '',
        output_price_per_mtok: item.output_price_per_mtok != null ? String(item.output_price_per_mtok) : '',
        image_price: item.image_price != null ? String(item.image_price) : '',
      }));
      setPriceDrafts(rows);
    } catch (e) {
      setPricingError(getApiErrorMessage(e, '加载模型单价列表失败'));
    } finally {
      setPricingLoading(false);
    }
  }, []);

  const handleSavePricing = async () => {
    if (!canEditPricing || pricingSaving) return;
    const payloadItems: AdminModelPriceUpsertItem[] = [];
    for (const row of priceDrafts) {
      const isImage = row.capability === 'image';
      const isEmbedding = row.capability === 'embedding';
      const inp = isImage ? { valid: true, value: null } : parseNullablePrice(row.input_price_per_mtok);
      const out = isImage || isEmbedding ? { valid: true, value: null } : parseNullablePrice(row.output_price_per_mtok);
      const img = isImage ? parseNullablePrice(row.image_price) : { valid: true, value: null };
      if (!inp.valid || !out.valid || !img.valid) {
        setPricingError(`模型「${row.model}」的单价须为 0 至 1,000,000 的合法数字，留空表示暂不计费`);
        return;
      }
      payloadItems.push({
        provider_id: row.provider_id,
        model: row.model,
        input_price_per_mtok: inp.value,
        output_price_per_mtok: out.value,
        image_price: img.value,
      });
    }

    setPricingSaving(true);
    setPricingError('');
    try {
      await adminApi.updateUsagePricing(payloadItems);
      setPricingOpen(false);
      setFeedback({ type: 'success', text: '模型单价配置已保存，参考费用已按最新单价重新折算' });
      void loadUsageOverview();
      if (logsExpanded) void loadLogs();
    } catch (e) {
      setPricingError(getApiErrorMessage(e, '保存模型单价失败'));
    } finally {
      setPricingSaving(false);
    }
  };

  const handleExportCsv = async () => {
    if (exportingCsv) return;
    setExportingCsv(true);
    setFeedback(null);
    try {
      const res = await adminApi.exportUsageCsv({
        from: fromDate || undefined,
        to: toDate || undefined,
        group_by: groupBy,
      });
      const blob = res.data instanceof Blob ? res.data : new Blob([res.data], { type: 'text/csv;charset=utf-8' });
      downloadBlobAsFile(blob, `bidmaster-usage-${groupBy}-${fromDate || 'all'}_${toDate || 'now'}.csv`);
      setFeedback({ type: 'success', text: 'CSV 对账单已开始下载' });
    } catch (e) {
      setFeedback({ type: 'error', text: getApiErrorMessage(e, '导出 CSV 对账单失败') });
    } finally {
      setExportingCsv(false);
    }
  };

  const applyQuickRange = (days: number) => {
    const r = getDateRangeStrings(days);
    setFromDate(r.from);
    setToDate(r.to);
    setActivePreset(days);
    setLogsPage(1);
  };

  const totals = summaryData?.totals;
  const totalCost = totals?.cost ?? totals?.cost_total ?? null;
  const hasAnyDailyCost = dailyItems.some((d) => typeof d.cost === 'number' && d.cost > 0);
  const dailyTrendPoints = useMemo(() => {
    return [...dailyItems]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((d) => ({
        date: d.key,
        tokens: d.total_tokens || 0,
        secondaryValue: hasAnyDailyCost ? d.cost || 0 : d.calls || 0,
        cost: d.cost,
        calls: d.calls,
      }));
  }, [dailyItems, hasAnyDailyCost]);

  const dimItems = summaryData?.items || [];
  const maxDimTokens = Math.max(1, ...dimItems.map((i) => i.total_tokens || 0));
  const logsTotalPages = Math.max(1, Math.ceil(logsTotal / 20));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* Top Toolbar */}
      <div className="bm-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div className="bm-segmented" role="group" aria-label="快捷时间范围">
            {[7, 30, 90].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => applyQuickRange(d)}
                className={`bm-segmented-item${activePreset === d ? ' is-active' : ''}`}
                style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
              >
                近 {d} 天
              </button>
            ))}
          </div>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setActivePreset(null);
              setLogsPage(1);
            }}
            className="bm-input bm-input-sm"
            style={{ width: '132px' }}
            aria-label="开始日期"
          />
          <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>至</span>
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setActivePreset(null);
              setLogsPage(1);
            }}
            className="bm-input bm-input-sm"
            style={{ width: '132px' }}
            aria-label="结束日期"
          />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => void openPricingDrawer()}
            className="bm-btn bm-btn-soft bm-btn-sm"
          >
            <SlidersHorizontal size={13} />
            <span>模型单价配置</span>
          </button>
          <button
            type="button"
            onClick={() => void loadUsageOverview()}
            disabled={loading}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <RefreshCw size={13} style={loading ? { animation: 'spin 1s linear infinite' } : undefined} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`bm-callout ${feedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
          style={{ alignItems: 'center', justifyContent: 'space-between' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {feedback.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ width: '24px', height: '24px' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {error && (
        <div className="bm-callout bm-callout-danger">
          <AlertCircle size={15} />
          <span>{error}</span>
        </div>
      )}

      {/* 4 Core Cost & Efficiency KPIs */}
      <div className="bm-kpi-grid">
        <div className="bm-kpi-card bm-kpi-accent-primary">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">总 Token 消耗</span>
            <span className="bm-kpi-icon" style={{ background: '#eff6ff', color: '#2563eb' }}>
              <Coins size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{formatCompactNumber(totals?.total_tokens)}</div>
          <div className="bm-kpi-meta">
            输入 {formatCompactNumber(totals?.prompt_tokens)} · 输出 {formatCompactNumber(totals?.completion_tokens)} ·{' '}
            {formatExactNumber(totals?.calls)} 次
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-success">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">参考总费用</span>
            <span className="bm-kpi-icon" style={{ background: '#ecfdf5', color: '#0f766e' }}>
              <Wallet size={15} />
            </span>
          </div>
          <div className="bm-kpi-value" style={{ color: totalCost != null ? '#0f766e' : 'var(--color-text-secondary)' }}>
            {formatCost(totalCost, '未配置单价')}
          </div>
          <div className="bm-kpi-meta">
            {totalCost == null
              ? '点击右上「模型单价配置」填写单价'
              : (totals?.unpriced_tokens || 0) > 0
                ? `按当前单价折算 · 另有 ${formatCompactNumber(totals?.unpriced_tokens)} 未定价`
                : '按当前配置单价实时折算'}
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-warning">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">单项目均耗</span>
            <span className="bm-kpi-icon" style={{ background: '#fffbeb', color: '#d97706' }}>
              <FolderKanban size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">
            {formatCompactNumber(totals?.avg_tokens_per_project)}
            <span style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-muted)', marginLeft: '4px' }}>
              Token
            </span>
          </div>
          <div className="bm-kpi-meta">
            覆盖 {formatExactNumber(totals?.projects_with_usage)} 个项目
            {totals?.avg_cost_per_project != null ? ` · 均摊 ${formatCost(totals.avg_cost_per_project)}` : ''}
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-neutral">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">平均响应耗时</span>
            <span className="bm-kpi-icon" style={{ background: '#f1f5f9', color: '#475569' }}>
              <Clock size={15} />
            </span>
          </div>
          <div className="bm-kpi-value">{formatLatencyMs(totals?.avg_latency_ms)}</div>
          <div className="bm-kpi-meta">
            <span title="当模型接口未返回精确 Token 数时，系统按字数自动估算的占比">
              估算占比 {formatPercent(totals?.estimated_ratio ?? 0, 1)}
            </span>{' '}
            · 生图 {formatExactNumber(totals?.images)} 张
          </div>
        </div>
      </div>

      {/* Embedded Daily Trend */}
      <section className="bm-card bm-card-pad">
        <div className="bm-card-header">
          <h3 className="bm-section-title">
            <TrendingUp size={15} color="var(--color-primary)" />
            <span>按日消耗趋势</span>
          </h3>
          <span className="bm-section-meta">
            参考费用按当前配置单价实时折算
          </span>
        </div>
        {loading && dailyItems.length === 0 ? (
          <div className="bm-empty" style={{ padding: '44px' }}>
            <Loader2 size={20} color="var(--color-primary)" className="animate-spin" />
          </div>
        ) : (
          <TrendDualAxisChart
            points={dailyTrendPoints}
            secondaryLabel={hasAnyDailyCost ? '参考费用 (¥)' : '调用次数'}
            secondaryFormat={hasAnyDailyCost ? 'currency' : 'number'}
            secondaryColor={hasAnyDailyCost ? '#0f766e' : '#059669'}
            emptyText="所选区间内暂无按日调用记录"
            height={224}
          />
        )}
      </section>

      {/* Single Segmented Dimension Breakdown Table */}
      <section className="bm-card bm-card-pad" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div className="bm-toolbar">
          <div className="bm-segmented bm-scroll-tabs" role="tablist" aria-label="用量聚合维度">
            {DIMENSION_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={groupBy === tab.value}
                onClick={() => setGroupBy(tab.value)}
                className={`bm-segmented-item${groupBy === tab.value ? ' is-active' : ''}`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleExportCsv()}
            disabled={exportingCsv}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <Download size={13} />
            <span>{exportingCsv ? '导出中...' : '导出 CSV 对账单'}</span>
          </button>
        </div>

        <div className="bm-table-wrap">
          <table className="bm-table">
            <thead>
              <tr>
                <th style={{ minWidth: '180px' }}>
                  {DIMENSION_TABS.find((t) => t.value === groupBy)?.label.replace(/^按/, '') || '维度'}
                </th>
                <th style={{ minWidth: '140px' }}>占比</th>
                <th style={{ textAlign: 'right' }}>调用次数</th>
                <th style={{ textAlign: 'right' }}>输入 Token</th>
                <th style={{ textAlign: 'right' }}>输出 Token</th>
                <th style={{ textAlign: 'right' }}>合计 Token</th>
                <th style={{ textAlign: 'right' }}>参考费用</th>
                {groupBy === 'model' && <th style={{ textAlign: 'right' }}>平均耗时</th>}
                {groupBy === 'model' && (
                  <th
                    style={{ textAlign: 'right' }}
                    title="当模型接口未返回精确 Token 数时，系统按字数自动估算的占比"
                  >
                    估算占比
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {loading && dimItems.length === 0 ? (
                <tr>
                  <td colSpan={groupBy === 'model' ? 9 : 7} style={{ textAlign: 'center', padding: '40px' }}>
                    <Loader2 size={20} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto' }} />
                  </td>
                </tr>
              ) : dimItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={groupBy === 'model' ? 9 : 7}
                    style={{ textAlign: 'center', padding: '36px', color: 'var(--color-text-muted)' }}
                  >
                    当前区间内暂无用量汇总记录
                  </td>
                </tr>
              ) : (
                dimItems.map((row) => {
                  const pct = Math.max(
                    (row.total_tokens || 0) > 0 ? 3 : 0,
                    Math.round(((row.total_tokens || 0) / maxDimTokens) * 100),
                  );
                  return (
                    <tr key={row.key}>
                      <td style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                        {groupBy === 'scene' ? getSceneLabel(row.key) : row.label || row.key || '未归类'}
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <div
                            style={{
                              flex: 1,
                              height: '6px',
                              borderRadius: '999px',
                              background: 'var(--color-surface-muted)',
                              overflow: 'hidden',
                            }}
                          >
                            <div
                              style={{
                                width: `${pct}%`,
                                height: '100%',
                                borderRadius: '999px',
                                background: '#2563eb',
                              }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                        {formatExactNumber(row.calls)}
                      </td>
                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                        {formatCompactNumber(row.prompt_tokens)}
                      </td>
                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                        {formatCompactNumber(row.completion_tokens)}
                      </td>
                      <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600, whiteSpace: 'nowrap' }}>
                        {formatCompactNumber(row.total_tokens)}
                      </td>
                      <td
                        className="whitespace-nowrap"
                        style={{
                          textAlign: 'right',
                          fontVariantNumeric: 'tabular-nums',
                          fontWeight: row.cost != null ? 600 : 400,
                          color: row.cost != null ? '#0f766e' : 'var(--color-text-muted)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {formatCost(row.cost, '未定价')}
                      </td>
                      {groupBy === 'model' && (
                        <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                          {formatLatencyMs(row.avg_latency_ms)}
                        </td>
                      )}
                      {groupBy === 'model' && (
                        <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                          {formatPercent(row.estimated_ratio ?? 0, 1)}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Collapsible Bottom Call Logs */}
      <section className="bm-card" style={{ overflow: 'hidden' }}>
        <div
          onClick={() => setLogsExpanded((v) => !v)}
          style={{
            padding: '14px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            cursor: 'pointer',
            background: logsExpanded ? 'var(--color-surface-subtle)' : 'var(--color-surface)',
            borderBottom: logsExpanded ? '1px solid var(--color-border)' : 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {logsExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            <ListFilter size={15} color="var(--color-primary)" />
            <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
              调用明细流水
            </span>
            <span className="bm-section-meta">
              {logsExpanded ? `共 ${formatExactNumber(logsTotal)} 条` : '点击展开检索单次模型调用与费用明细'}
            </span>
          </div>
          <span style={{ fontSize: '12px', color: 'var(--color-primary)', fontWeight: 500 }}>
            {logsExpanded ? '收起' : '展开明细'}
          </span>
        </div>

        {logsExpanded && (
          <div style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="bm-toolbar">
              <div className="bm-filter-bar">
                <select
                  value={logUserId}
                  onChange={(e) => {
                    setLogUserId(e.target.value);
                    setLogsPage(1);
                  }}
                  className="bm-select bm-select-sm"
                  style={{ width: '140px' }}
                  aria-label="筛选成员"
                >
                  <option value="">全部成员</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>
                      {m.name}
                    </option>
                  ))}
                </select>

                <select
                  value={logScene}
                  onChange={(e) => {
                    setLogScene(e.target.value);
                    setLogsPage(1);
                  }}
                  className="bm-select bm-select-sm"
                  style={{ width: '132px' }}
                  aria-label="筛选业务环节"
                >
                  <option value="">全部业务环节</option>
                  {Object.entries(SCENE_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>

                <select
                  value={logCapability}
                  onChange={(e) => {
                    setLogCapability(e.target.value);
                    setLogsPage(1);
                  }}
                  className="bm-select bm-select-sm"
                  style={{ width: '116px' }}
                  aria-label="筛选能力类型"
                >
                  <option value="">全部能力</option>
                  <option value="llm">对话模型</option>
                  <option value="embedding">知识库检索</option>
                  <option value="image">AI 配图</option>
                </select>

                <div className="bm-search-box" style={{ width: '180px' }}>
                  <span className="bm-search-icon">
                    <Search size={13} />
                  </span>
                  <input
                    type="text"
                    value={logModel}
                    onChange={(e) => {
                      setLogModel(e.target.value);
                      setLogsPage(1);
                    }}
                    placeholder="搜索模型名称..."
                    className="bm-input bm-input-sm"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={() => void loadLogs()}
                disabled={logsLoading}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RefreshCw size={13} style={logsLoading ? { animation: 'spin 1s linear infinite' } : undefined} />
                <span>查询</span>
              </button>
            </div>

            {logsError && <div className="bm-callout bm-callout-danger">{logsError}</div>}

            <div className="bm-table-wrap">
              <table className="bm-table">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>成员 / 项目</th>
                    <th>业务环节</th>
                    <th>模型</th>
                    <th style={{ textAlign: 'right' }}>Token / 数量</th>
                    <th style={{ textAlign: 'right' }}>参考费用</th>
                    <th style={{ textAlign: 'right' }}>耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {logsLoading && logs.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', padding: '36px' }}>
                        <Loader2 size={18} color="var(--color-primary)" className="animate-spin" style={{ margin: '0 auto' }} />
                      </td>
                    </tr>
                  ) : logs.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', padding: '32px', color: 'var(--color-text-muted)' }}>
                        暂无符合条件的调用明细
                      </td>
                    </tr>
                  ) : (
                    logs.map((row) => {
                      const capMeta = CAPABILITY_LABELS[row.capability] || CAPABILITY_LABELS.llm;
                      return (
                        <tr key={row.id}>
                          <td className="whitespace-nowrap" style={{ fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                            {formatDateTime(row.created_at, true)}
                          </td>
                          <td>
                            <div style={{ fontWeight: 500, color: 'var(--color-text)' }}>
                              {row.user_name || '系统任务'}
                            </div>
                            {row.project_name && (
                              <div
                                style={{
                                  fontSize: '11.5px',
                                  color: 'var(--color-text-muted)',
                                  maxWidth: '190px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                                title={row.project_name}
                              >
                                {row.project_name}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className="bm-badge bm-badge-neutral">
                              {row.scene_label || getSceneLabel(row.scene)}
                            </span>
                          </td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                              <span
                                style={{
                                  fontSize: '10.5px',
                                  fontWeight: 600,
                                  padding: '1px 6px',
                                  borderRadius: '999px',
                                  background: capMeta.bg,
                                  color: capMeta.color,
                                  border: `1px solid ${capMeta.border}`,
                                }}
                              >
                                {capMeta.label}
                              </span>
                              <span style={{ fontSize: '12.5px', fontWeight: 500 }}>{row.model || '—'}</span>
                            </div>
                          </td>
                          <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                            {row.capability === 'image' ? (
                              <strong>{row.images_count} 张</strong>
                            ) : (
                              <div>
                                <strong>{formatCompactNumber(row.total_tokens)}</strong>
                                <div style={{ fontSize: '11px', color: 'var(--color-text-muted)' }}>
                                  {formatCompactNumber(row.prompt_tokens)} / {formatCompactNumber(row.completion_tokens)}
                                </div>
                              </div>
                            )}
                          </td>
                          <td
                            className="whitespace-nowrap"
                            style={{
                              textAlign: 'right',
                              fontVariantNumeric: 'tabular-nums',
                              color: row.cost != null ? '#0f766e' : 'var(--color-text-muted)',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {formatCost(row.cost, '—')}
                          </td>
                          <td className="whitespace-nowrap" style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontSize: '12px', color: 'var(--color-text-secondary)', whiteSpace: 'nowrap' }}>
                            {formatLatencyMs(row.latency_ms)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              <span>
                共 {formatExactNumber(logsTotal)} 条 · 第 {logsPage} / {logsTotalPages} 页
              </span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  disabled={logsPage <= 1 || logsLoading}
                  onClick={() => setLogsPage((p) => Math.max(1, p - 1))}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={logsPage >= logsTotalPages || logsLoading}
                  onClick={() => setLogsPage((p) => Math.min(logsTotalPages, p + 1))}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  下一页
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* ==================== RIGHT SLIDE-OVER: MODEL PRICING DRAWER ==================== */}
      <AdminDrawer
        open={pricingOpen}
        title="模型单价配置"
        subtitle={`参考费用按当前配置单价实时折算（币种：${pricingCurrency} ¥）`}
        width="640px"
        onClose={() => setPricingOpen(false)}
        footer={
          <>
            <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>
              {canEditPricing ? '单价留空表示暂不计费，保存后立即按新单价重新折算' : '当前账号仅可查看用量与单价，如需修改单价请联系管理员'}
            </span>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" onClick={() => setPricingOpen(false)} className="bm-btn bm-btn-secondary bm-btn-sm">
                关闭
              </button>
              {canEditPricing && (
                <button
                  type="button"
                  disabled={pricingSaving || priceDrafts.length === 0}
                  onClick={() => void handleSavePricing()}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  <Save size={13} />
                  <span>{pricingSaving ? '保存中...' : '保存单价'}</span>
                </button>
              )}
            </div>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="bm-callout bm-callout-info" style={{ fontSize: '12.5px' }}>
            <Info size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div className="flex-1 leading-relaxed">
              参考费用按当前配置单价实时折算，不改写原始调用流水。系统不内置默认单价，未配置单价的模型将显示「未定价」并单独计入未定价 Token 统计。
            </div>
          </div>

          {pricingError && <div className="bm-callout bm-callout-danger">{pricingError}</div>}

          {pricingLoading ? (
            <div className="bm-empty" style={{ padding: '48px 16px' }}>
              <Loader2 size={22} color="var(--color-primary)" className="animate-spin" />
            </div>
          ) : priceDrafts.length === 0 ? (
            <div className="bm-empty" style={{ padding: '48px 16px', fontSize: '13px' }}>
              暂无已调用的模型记录，待产生模型调用后即可在此配置对应单价
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {priceDrafts.map((row, idx) => {
                const capMeta = CAPABILITY_LABELS[row.capability] || CAPABILITY_LABELS.llm;
                const isImage = row.capability === 'image';
                const isEmbedding = row.capability === 'embedding';
                return (
                  <div
                    key={`${row.provider_id}::${row.model}::${idx}`}
                    style={{
                      padding: '13px 15px',
                      borderRadius: '10px',
                      border: '1px solid var(--color-border)',
                      background: 'var(--color-surface-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 }}>
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 600,
                            padding: '1px 6px',
                            borderRadius: '999px',
                            background: capMeta.bg,
                            color: capMeta.color,
                            border: `1px solid ${capMeta.border}`,
                          }}
                        >
                          {capMeta.label}
                        </span>
                        <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                          {row.model}
                        </span>
                      </div>
                      <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)' }}>
                        {row.provider_name} · 累计 {formatExactNumber(row.calls)} 次
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: isImage || isEmbedding || isMobile ? '1fr' : 'repeat(2, minmax(0, 1fr))',
                        gap: '10px',
                      }}
                    >
                      {isImage ? (
                        <div>
                          <label className="bm-label" style={{ fontSize: '11.5px', marginBottom: '4px' }}>
                            生图单价（¥ / 张）
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            disabled={!canEditPricing}
                            value={row.image_price}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPriceDrafts((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, image_price: val } : item)),
                              );
                            }}
                            placeholder="如 0.25"
                            className="bm-input bm-input-sm"
                          />
                        </div>
                      ) : isEmbedding ? (
                        <div>
                          <label className="bm-label" style={{ fontSize: '11.5px', marginBottom: '4px' }}>
                            向量输入单价（¥ / 百万 Token）
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            disabled={!canEditPricing}
                            value={row.input_price_per_mtok}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPriceDrafts((prev) =>
                                prev.map((item, i) => (i === idx ? { ...item, input_price_per_mtok: val } : item)),
                              );
                            }}
                            placeholder="如 0.50"
                            className="bm-input bm-input-sm"
                          />
                        </div>
                      ) : (
                        <>
                          <div>
                            <label className="bm-label" style={{ fontSize: '11.5px', marginBottom: '4px' }}>
                              输入单价（¥ / 百万 Token）
                            </label>
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              disabled={!canEditPricing}
                              value={row.input_price_per_mtok}
                              onChange={(e) => {
                                const val = e.target.value;
                                setPriceDrafts((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, input_price_per_mtok: val } : item)),
                                );
                              }}
                              placeholder="如 2.00"
                              className="bm-input bm-input-sm"
                            />
                          </div>
                          <div>
                            <label className="bm-label" style={{ fontSize: '11.5px', marginBottom: '4px' }}>
                              输出单价（¥ / 百万 Token）
                            </label>
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              disabled={!canEditPricing}
                              value={row.output_price_per_mtok}
                              onChange={(e) => {
                                const val = e.target.value;
                                setPriceDrafts((prev) =>
                                  prev.map((item, i) => (i === idx ? { ...item, output_price_per_mtok: val } : item)),
                                );
                              }}
                              placeholder="如 8.00"
                              className="bm-input bm-input-sm"
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </AdminDrawer>
    </div>
  );
}
