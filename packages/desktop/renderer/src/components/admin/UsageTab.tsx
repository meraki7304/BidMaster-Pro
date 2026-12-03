import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Coins,
  Download,
  FolderKanban,
  Info,
  ListFilter,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  TrendingUp,
  Wallet,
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
import { ADMIN_PERMISSIONS, hasPermission } from '../../utils/permissions';
import AdminFeedbackCallout, { type AdminFeedback } from './AdminFeedbackCallout';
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
import { confirmDialog } from '@/components/common/ConfirmDialog';
import KpiCard from '@/components/common/KpiCard';
import PaginationBar from '@/components/common/PaginationBar';
import SectionHeader from '@/components/common/SectionHeader';
import Tooltip from '@/components/common/Tooltip';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription } from '@/components/ui/empty';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import {
  SELECT_EMPTY_VALUE,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from '@/components/ui/select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn } from '@/lib/utils';

const DIMENSION_TABS: Array<{ value: Exclude<AdminUsageGroupBy, 'day'>; label: string }> = [
  { value: 'user', label: '按成员' },
  { value: 'project', label: '按项目' },
  { value: 'scene', label: '按业务环节' },
  { value: 'model', label: '按模型' },
];

const ESTIMATED_RATIO_HINT = '当模型接口未返回精确 Token 数时，系统按字数自动估算的占比';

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

// 单价草稿里会被保存的字段，序列化后用于比较是否有改动
function serializePriceDrafts(rows: PriceDraftRow[]): string {
  return rows
    .map((row) => [row.provider_id, row.model, row.input_price_per_mtok, row.output_price_per_mtok, row.image_price].join('\u0001'))
    .join('\n');
}

export default function UsageTab() {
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
  const [feedback, setFeedback] = useState<AdminFeedback | null>(null);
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
  const [debouncedLogModel, setDebouncedLogModel] = useState('');
  const [members, setMembers] = useState<AdminMemberItem[]>([]);

  // Right slide-over Model Pricing Drawer
  const [pricingOpen, setPricingOpen] = useState(false);
  const [pricingLoading, setPricingLoading] = useState(false);
  const [pricingSaving, setPricingSaving] = useState(false);
  const [pricingError, setPricingError] = useState('');
  const [pricingCurrency, setPricingCurrency] = useState('CNY');
  const [priceDrafts, setPriceDrafts] = useState<PriceDraftRow[]>([]);
  // 打开抽屉时载入的单价（序列化），用于判断是否有未保存修改
  const [priceBaseline, setPriceBaseline] = useState('');

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedLogModel(logModel.trim());
      setLogsPage(1);
    }, 260);
    return () => window.clearTimeout(t);
  }, [logModel]);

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
        model: debouncedLogModel || undefined,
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
  }, [fromDate, toDate, logUserId, logScene, logCapability, debouncedLogModel, logsPage]);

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
        provider_name: item.provider_name || item.provider_id || '默认平台',
        model: item.model || '',
        capability: item.capability || 'llm',
        calls: item.calls || 0,
        last_used_at: item.last_used_at,
        input_price_per_mtok: item.input_price_per_mtok != null ? String(item.input_price_per_mtok) : '',
        output_price_per_mtok: item.output_price_per_mtok != null ? String(item.output_price_per_mtok) : '',
        image_price: item.image_price != null ? String(item.image_price) : '',
      }));
      setPriceDrafts(rows);
      setPriceBaseline(serializePriceDrafts(rows));
    } catch (e) {
      setPricingError(getApiErrorMessage(e, '加载模型单价列表失败'));
    } finally {
      setPricingLoading(false);
    }
  }, []);

  const pricingDirty = priceBaseline !== '' && serializePriceDrafts(priceDrafts) !== priceBaseline;

  // 有未保存修改时，关闭前先确认放弃（Esc、点遮罩、右上角关闭、底部“关闭”都走这里）；没有改动时直接关
  const requestClosePricing = async () => {
    if (pricingSaving) return;
    if (pricingDirty) {
      const ok = await confirmDialog({
        title: '放弃未保存的修改？',
        description: '模型单价有尚未保存的修改，关闭后这些修改将丢失。',
        confirmText: '放弃修改',
        tone: 'danger',
      });
      if (!ok) return;
    }
    setPricingOpen(false);
  };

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
      setFeedback({ type: 'success', text: '模型单价已保存，参考费用已重新折算' });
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
    <div className="flex flex-col gap-5">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            variant="segmented"
            size="sm"
            rovingFocus={false}
            aria-label="快捷时间范围"
            value={activePreset ? String(activePreset) : ''}
            onValueChange={(next) => {
              // 再次点击已选中项时 Radix 给出空值：按当前项重新套用（区间终点随之更新到今天）
              const days = next ? Number(next) : activePreset;
              if (days) applyQuickRange(days);
            }}
          >
            {[7, 30, 90].map((d) => (
              <ToggleGroupItem key={d} value={String(d)}>
                近 {d} 天
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {/* 起止日期作为一个整体换行，手机端占满一行 */}
          <div className="flex items-center gap-2 max-md:w-full">
            <Input
              size="sm"
              type="date"
              value={fromDate}
              onChange={(e) => {
                setFromDate(e.target.value);
                setActivePreset(null);
                setLogsPage(1);
              }}
              className="min-w-0 flex-1 md:w-33 md:flex-none"
              aria-label="开始日期"
            />
            <span className="shrink-0 text-xs text-muted-foreground">至</span>
            <Input
              size="sm"
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setActivePreset(null);
                setLogsPage(1);
              }}
              className="min-w-0 flex-1 md:w-33 md:flex-none"
              aria-label="结束日期"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="soft"
            size="sm"
            type="button"
            onClick={() => void openPricingDrawer()}
          >
            <SlidersHorizontal />
            <span>模型单价配置</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => void loadUsageOverview()}
            disabled={loading}
          >
            <RefreshCw className={cn(loading && 'animate-spin')} />
            <span>刷新</span>
          </Button>
        </div>
      </div>

      {feedback && <AdminFeedbackCallout feedback={feedback} onClose={() => setFeedback(null)} />}

      {error && (
        <Alert variant="danger">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {/* 4 Core Cost & Efficiency KPIs */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          tone="primary"
          icon={<Coins />}
          label="总 Token 消耗"
          value={formatCompactNumber(totals?.total_tokens)}
          meta={`输入 ${formatCompactNumber(totals?.prompt_tokens)} · 输出 ${formatCompactNumber(totals?.completion_tokens)} · ${formatExactNumber(totals?.calls)} 次`}
        />

        <KpiCard
          tone="success"
          iconTone="teal"
          icon={<Wallet />}
          label="参考总费用"
          value={formatCost(totalCost, '未配置单价')}
          valueTone={totalCost != null ? 'teal' : 'neutral'}
          meta={
            totalCost == null
              ? '在「模型单价配置」中填写单价后显示'
              : (totals?.unpriced_tokens || 0) > 0
                ? `另有 ${formatCompactNumber(totals?.unpriced_tokens)} Token 未定价`
                : undefined
          }
        />

        <KpiCard
          tone="warning"
          icon={<FolderKanban />}
          label="单项目均耗"
          value={formatCompactNumber(totals?.avg_tokens_per_project)}
          unit="Token"
          meta={`覆盖 ${formatExactNumber(totals?.projects_with_usage)} 个项目${
            totals?.avg_cost_per_project != null ? ` · 均摊 ${formatCost(totals.avg_cost_per_project)}` : ''
          }`}
        />

        <KpiCard
          tone="neutral"
          icon={<Clock />}
          label="平均响应耗时"
          value={formatLatencyMs(totals?.avg_latency_ms)}
          meta={
            <>
              <Tooltip content={ESTIMATED_RATIO_HINT}>
                <span>估算占比 {formatPercent(totals?.estimated_ratio ?? 0, 1)}</span>
              </Tooltip>{' '}
              · 配图 {formatExactNumber(totals?.images)} 张
            </>
          }
        />
      </div>

      {/* Embedded Daily Trend */}
      <Card asChild>
        <section>
          <CardContent className="flex flex-col gap-3.5">
            <SectionHeader icon={<TrendingUp />} title="按日消耗趋势" />
            {loading && dailyItems.length === 0 ? (
              <Empty className="p-12">
                <Spinner className="size-5 text-primary" />
              </Empty>
            ) : (
              <TrendDualAxisChart
                points={dailyTrendPoints}
                secondaryLabel={hasAnyDailyCost ? '参考费用 (¥)' : '调用次数'}
                secondaryFormat={hasAnyDailyCost ? 'currency' : 'number'}
                secondaryColor={hasAnyDailyCost ? 'var(--teal)' : 'var(--success)'}
                emptyText="所选区间内暂无按日调用记录"
                height={224}
              />
            )}
          </CardContent>
        </section>
      </Card>

      {/* Single Segmented Dimension Breakdown Table */}
      <Card asChild>
        <section className="gap-3.5 px-4 md:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
            <ToggleGroup
              type="single"
              variant="segmented"
              rovingFocus={false}
              aria-label="用量聚合维度"
              value={groupBy}
              onValueChange={(next) => {
                // 再次点击已选中项时 Radix 给出空值，聚合维度始终保持一个取值
                if (next) setGroupBy(next as typeof groupBy);
              }}
            >
              {DIMENSION_TABS.map((tab) => (
                <ToggleGroupItem key={tab.value} value={tab.value}>
                  {tab.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>

            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void handleExportCsv()}
              disabled={exportingCsv}
            >
              <Download />
              <span>{exportingCsv ? '导出中...' : '导出 CSV 对账单'}</span>
            </Button>
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-45">
                  {DIMENSION_TABS.find((t) => t.value === groupBy)?.label.replace(/^按/, '') || '维度'}
                </TableHead>
                <TableHead className="min-w-35">占比</TableHead>
                <TableHead className="text-right">调用次数</TableHead>
                <TableHead className="text-right">输入 Token</TableHead>
                <TableHead className="text-right">输出 Token</TableHead>
                <TableHead className="text-right">合计 Token</TableHead>
                <TableHead className="text-right">参考费用</TableHead>
                {groupBy === 'model' && <TableHead className="text-right">平均耗时</TableHead>}
                {groupBy === 'model' && (
                  <TableHead className="text-right">
                    <Tooltip content={ESTIMATED_RATIO_HINT}>
                      <span>估算占比</span>
                    </Tooltip>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && dimItems.length === 0 ? (
                <TableEmpty colSpan={groupBy === 'model' ? 9 : 7} className="p-10 text-center">
                  <Spinner aria-hidden="true" className="mx-auto my-0 size-5 text-primary" />
                </TableEmpty>
              ) : dimItems.length === 0 ? (
                <TableEmpty colSpan={groupBy === 'model' ? 9 : 7} className="p-10 text-center text-muted-foreground">
                  当前区间内暂无用量汇总记录
                </TableEmpty>
              ) : (
                dimItems.map((row) => {
                  const pct = Math.max(
                    (row.total_tokens || 0) > 0 ? 3 : 0,
                    Math.round(((row.total_tokens || 0) / maxDimTokens) * 100),
                  );
                  return (
                    <TableRow key={row.key}>
                      <TableCell className="font-medium text-foreground">
                        {groupBy === 'scene' ? getSceneLabel(row.key, row.label) : row.label || row.key || '未归类'}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <div
                              className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                          >
                            <div
                                className="h-full rounded-full bg-primary"
                              style={{
                                width: `${pct}%`,
                              }}
                            />
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right tabular-nums">
                        {formatExactNumber(row.calls)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                        {formatCompactNumber(row.prompt_tokens)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                        {formatCompactNumber(row.completion_tokens)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-right font-semibold tabular-nums">
                        {formatCompactNumber(row.total_tokens)}
                      </TableCell>
                      <TableCell
                        className={cn('whitespace-nowrap text-right tabular-nums', row.cost != null ? 'font-semibold text-teal' : 'font-normal text-muted-foreground')}
                      >
                        {formatCost(row.cost, '未定价')}
                      </TableCell>
                      {groupBy === 'model' && (
                        <TableCell className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                          {formatLatencyMs(row.avg_latency_ms)}
                        </TableCell>
                      )}
                      {groupBy === 'model' && (
                        <TableCell className="whitespace-nowrap text-right text-muted-foreground tabular-nums">
                          {formatPercent(row.estimated_ratio ?? 0, 1)}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </section>
      </Card>

      {/* Collapsible Bottom Call Logs */}
      <Collapsible asChild open={logsExpanded} onOpenChange={setLogsExpanded}>
        <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
          <section>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                className={cn(
                  'h-auto min-h-12 w-full justify-between gap-3 rounded-none px-4 py-3.5 text-left font-normal whitespace-normal focus-visible:-outline-offset-2 md:px-5',
                  logsExpanded
                    ? 'border-b-border bg-muted/50 hover:not-disabled:bg-muted/50'
                    : 'bg-card hover:not-disabled:bg-muted/50',
                )}
                type="button"
              >
                <span className="flex items-center gap-2">
                  {logsExpanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                  <ListFilter className="size-4 text-primary" />
                  <span className="text-base font-semibold text-foreground">
                    调用明细流水
                  </span>
                  {logsExpanded && (
                    <span className="text-xs text-muted-foreground">共 {formatExactNumber(logsTotal)} 条</span>
                  )}
                </span>
                <span className="shrink-0 text-xs font-medium text-primary">
                  {logsExpanded ? '收起' : '展开明细'}
                </span>
              </Button>
            </CollapsibleTrigger>

            <CollapsibleContent>
              <div className="flex flex-col gap-3 px-4 py-4 md:px-5">
                {/* 筛选条：手机端搜索框占满首行，三个下拉与刷新按钮两两成行；桌面端单行排列、刷新靠右 */}
                <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center">
                  <Select
                    value={toSelectValue(logUserId)}
                    onValueChange={(v) => {
                      setLogUserId(fromSelectValue(v));
                      setLogsPage(1);
                    }}
                  >
                    <SelectTrigger size="sm" className="md:w-35" aria-label="筛选成员">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>全部成员</SelectItem>
                      {members.map((m) => (
                        <SelectItem key={m.user_id} value={m.user_id}>
                          {m.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select
                    value={toSelectValue(logScene)}
                    onValueChange={(v) => {
                      setLogScene(fromSelectValue(v));
                      setLogsPage(1);
                    }}
                  >
                    <SelectTrigger size="sm" className="md:w-33" aria-label="筛选业务环节">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>全部业务环节</SelectItem>
                      {Object.entries(SCENE_LABELS).map(([k, label]) => (
                        <SelectItem key={k} value={k}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select
                    value={toSelectValue(logCapability)}
                    onValueChange={(v) => {
                      setLogCapability(fromSelectValue(v));
                      setLogsPage(1);
                    }}
                  >
                    <SelectTrigger size="sm" className="md:w-29" aria-label="筛选能力类型">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={SELECT_EMPTY_VALUE}>全部能力</SelectItem>
                      <SelectItem value="llm">对话模型</SelectItem>
                      <SelectItem value="embedding">检索模型</SelectItem>
                      <SelectItem value="image">配图模型</SelectItem>
                    </SelectContent>
                  </Select>

                  <InputGroup size="sm" className="col-span-2 -order-1 md:order-none md:w-45">
                    <InputGroupAddon>
                      <Search />
                    </InputGroupAddon>
                    <InputGroupInput
                      type="text"
                      value={logModel}
                      onChange={(e) => setLogModel(e.target.value)}
                      placeholder="搜索模型名称..."
                    />
                  </InputGroup>

                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => void loadLogs()}
                    disabled={logsLoading}
                    className="md:ml-auto"
                  >
                    <RefreshCw className={cn(logsLoading && 'animate-spin')} />
                    <span>刷新</span>
                  </Button>
                </div>

                {logsError && (
                  <Alert variant="danger">
                    <AlertDescription>{logsError}</AlertDescription>
                  </Alert>
                )}

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>时间</TableHead>
                      <TableHead>成员 / 项目</TableHead>
                      <TableHead>业务环节</TableHead>
                      <TableHead>模型</TableHead>
                      <TableHead className="text-right">Token / 数量</TableHead>
                      <TableHead className="text-right">参考费用</TableHead>
                      <TableHead className="text-right">耗时</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {logsLoading && logs.length === 0 ? (
                      <TableEmpty colSpan={7} className="p-10 text-center">
                        <Spinner aria-hidden="true" className="mx-auto my-0 size-5 text-primary" />
                      </TableEmpty>
                    ) : logs.length === 0 ? (
                      <TableEmpty colSpan={7} className="p-8 text-center text-muted-foreground">
                        暂无符合条件的调用明细
                      </TableEmpty>
                    ) : (
                      logs.map((row) => {
                        const capMeta = CAPABILITY_LABELS[row.capability] || CAPABILITY_LABELS.llm;
                        return (
                          <TableRow key={row.id}>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                              {formatDateTime(row.created_at, true)}
                            </TableCell>
                            <TableCell>
                              <div className="font-medium text-foreground">
                                {row.user_name || '系统任务'}
                              </div>
                              {row.project_name && (
                                <div
                                    className="max-w-47.5 truncate text-2xs text-muted-foreground"
                                  title={row.project_name}
                                >
                                  {row.project_name}
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              <Badge variant="neutral">
                                {getSceneLabel(row.scene, row.scene_label)}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <div className="flex items-center gap-1.5">
                                <Badge variant={capMeta.tone} size="sm" className="font-semibold">
                                  {capMeta.label}
                                </Badge>
                                <span className="text-xs font-medium">{row.model || '—'}</span>
                              </div>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right tabular-nums">
                              {row.capability === 'image' ? (
                                <strong>{row.images_count} 张</strong>
                              ) : (
                                <div>
                                  <strong>{formatCompactNumber(row.total_tokens)}</strong>
                                  <div className="text-2xs text-muted-foreground">
                                    {formatCompactNumber(row.prompt_tokens)} / {formatCompactNumber(row.completion_tokens)}
                                  </div>
                                </div>
                              )}
                            </TableCell>
                            <TableCell
                              className={cn('whitespace-nowrap text-right tabular-nums', row.cost != null ? 'text-teal' : 'text-muted-foreground')}
                            >
                              {formatCost(row.cost, '—')}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right text-xs text-muted-foreground tabular-nums">
                              {formatLatencyMs(row.latency_ms)}
                            </TableCell>
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>

                <PaginationBar page={logsPage} totalPages={logsTotalPages} onPageChange={setLogsPage} disabled={logsLoading} />
              </div>
            </CollapsibleContent>
          </section>
        </Card>
      </Collapsible>

      {/* ==================== RIGHT SLIDE-OVER: MODEL PRICING DRAWER ==================== */}
      <Sheet
        open={pricingOpen}
        onOpenChange={(next) => {
          if (!next) void requestClosePricing();
        }}
      >
        <SheetContent side="right" size="default" dismissible={!pricingSaving}>
          <SheetHeader>
            <SheetTitle>模型单价配置</SheetTitle>
            <SheetDescription>币种：{pricingCurrency}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <div className="flex flex-col gap-3.5">
              <Alert variant="info" size="sm">
                <Info />
                <AlertDescription className="leading-relaxed">
                  未填单价的模型显示「未定价」，不计入费用。
                </AlertDescription>
              </Alert>

              {pricingError && (
                <Alert variant="danger">
                  <AlertDescription>{pricingError}</AlertDescription>
                </Alert>
              )}

              {pricingLoading ? (
                <Empty className="px-4 py-12">
                  <Spinner className="size-6 text-primary" />
                </Empty>
              ) : priceDrafts.length === 0 ? (
                <Empty className="px-4 py-12">
                  <EmptyDescription>暂无已调用的模型记录，待产生模型调用后即可在此配置对应单价</EmptyDescription>
                </Empty>
              ) : (
                <div className="flex flex-col gap-3">
                  {priceDrafts.map((row, idx) => {
                    const capMeta = CAPABILITY_LABELS[row.capability] || CAPABILITY_LABELS.llm;
                    const isImage = row.capability === 'image';
                    const isEmbedding = row.capability === 'embedding';
                    return (
                      <div
                        className="flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-4 py-3.5"
                        key={`${row.provider_id}::${row.model}::${idx}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <Badge variant={capMeta.tone} size="sm" className="font-semibold">
                              {capMeta.label}
                            </Badge>
                            <span className="text-sm font-semibold text-foreground">
                              {row.model}
                            </span>
                          </div>
                          <span className="text-2xs text-muted-foreground">
                            {row.provider_name} · 累计 {formatExactNumber(row.calls)} 次
                          </span>
                        </div>

                        <div
                          className={cn('grid grid-cols-1 gap-2.5', !isImage && !isEmbedding && 'md:grid-cols-2')}
                        >
                          {isImage ? (
                            <Field className="gap-1">
                              <FieldLabel htmlFor={`admin-price-${idx}-image`} className="text-2xs">
                                配图单价（¥ / 张）
                              </FieldLabel>
                              <Input
                                id={`admin-price-${idx}-image`}
                                size="sm"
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
                              />
                            </Field>
                          ) : isEmbedding ? (
                            <Field className="gap-1">
                              <FieldLabel htmlFor={`admin-price-${idx}-input`} className="text-2xs">
                                输入单价（¥ / 百万 Token）
                              </FieldLabel>
                              <Input
                                id={`admin-price-${idx}-input`}
                                size="sm"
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
                              />
                            </Field>
                          ) : (
                            <>
                              <Field className="gap-1">
                                <FieldLabel htmlFor={`admin-price-${idx}-input`} className="text-2xs">
                                  输入单价（¥ / 百万 Token）
                                </FieldLabel>
                                <Input
                                  id={`admin-price-${idx}-input`}
                                  size="sm"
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
                                />
                              </Field>
                              <Field className="gap-1">
                                <FieldLabel htmlFor={`admin-price-${idx}-output`} className="text-2xs">
                                  输出单价（¥ / 百万 Token）
                                </FieldLabel>
                                <Input
                                  id={`admin-price-${idx}-output`}
                                  size="sm"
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
                                />
                              </Field>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </SheetBody>
          <SheetFooter>
            <span className="text-xs text-muted-foreground">
              {canEditPricing ? '' : '当前账号仅可查看单价，如需修改请联系管理员'}
            </span>
            <div className="flex gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={pricingSaving}
                onClick={() => void requestClosePricing()}
              >
                关闭
              </Button>
              {canEditPricing && (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={pricingSaving || priceDrafts.length === 0}
                  onClick={() => void handleSavePricing()}
                >
                  <Save />
                  <span>{pricingSaving ? '保存中...' : '保存单价'}</span>
                </Button>
              )}
            </div>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
}
