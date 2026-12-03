import { useEffect, useMemo, useState } from 'react';
import type { AdminStageDistributionItem } from '../../services/api';
import { formatCompactNumber, formatCost, formatExactNumber } from './adminFormatters';
import { Empty, EmptyDescription } from '@/components/ui/empty';
import { cn } from '@/lib/utils';

// 图表配色：值是设计令牌引用（styles/globals.css 的 --chart-N 等），通过 style 的 fill / stroke / background
// 整值使用；需要半透明时用 color-mix，不要拼接十六进制透明度

/* ==========================================================================
   1. 响应式双轴面积 + 折线趋势图（纯手写 SVG，支持总览/用量两种指标模式）
   ========================================================================== */

export interface AdminTrendSeriesPoint {
  date: string;
  tokens: number;
  secondaryValue: number;
  cost?: number | null;
  projects_created?: number;
  active_users?: number;
  calls?: number;
}

interface TrendDualAxisChartProps {
  points: AdminTrendSeriesPoint[];
  secondaryLabel: string;
  secondaryFormat?: 'number' | 'currency';
  secondaryColor?: string;
  emptyText?: string;
  height?: number;
}

export function TrendDualAxisChart({
  points,
  secondaryLabel,
  secondaryFormat = 'number',
  secondaryColor = 'var(--chart-2)',
  emptyText = '当前时间范围内暂无趋势数据',
  height = 240,
}: TrendDualAxisChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const safePoints = useMemo(() => (Array.isArray(points) ? points : []), [points]);

  // 窄容器（手机）按实际宽度绘制，坐标文字保持真实字号；宽容器沿用 680 设计宽度等比放大
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = containerEl;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setContainerWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerEl]);

  const width = containerWidth ? Math.max(280, Math.min(680, containerWidth)) : 680;
  const isCompact = width < 480;
  const padTop = 20;
  const padRight = isCompact ? 44 : 56;
  const padBottom = 32;
  const padLeft = isCompact ? 44 : 56;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const computed = useMemo(() => {
    if (safePoints.length === 0) return null;
    const maxTokens = Math.max(100, ...safePoints.map((p) => p.tokens || 0));
    const maxSecondary = Math.max(
      secondaryFormat === 'currency' ? 1 : 4,
      ...safePoints.map((p) => p.secondaryValue || 0),
    );

    const niceMax = (v: number) => {
      if (v <= 0) return 1;
      const mag = Math.pow(10, Math.floor(Math.log10(v)));
      const norm = v / mag;
      const step = norm <= 1.2 ? 1.2 : norm <= 2 ? 2 : norm <= 3 ? 3 : norm <= 5 ? 5 : 10;
      return step * mag;
    };

    const yTokenMax = Math.ceil(niceMax(maxTokens));
    const ySecMax = secondaryFormat === 'currency' ? niceMax(maxSecondary) : Math.ceil(niceMax(maxSecondary));

    const stepX = safePoints.length > 1 ? plotW / (safePoints.length - 1) : 0;
    const coords = safePoints.map((p, i) => {
      const x = safePoints.length > 1 ? padLeft + i * stepX : padLeft + plotW / 2;
      const yTokens = padTop + plotH - ((p.tokens || 0) / yTokenMax) * plotH;
      const ySec = padTop + plotH - ((p.secondaryValue || 0) / ySecMax) * plotH;
      return { x, yTokens, ySec, point: p };
    });

    const tokenLinePath = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.yTokens.toFixed(1)}`)
      .join(' ');
    const tokenAreaPath =
      coords.length > 0
        ? `${tokenLinePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
        : '';
    const secLinePath = coords
      .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.ySec.toFixed(1)}`)
      .join(' ');

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      y: padTop + plotH * (1 - t),
      tokenVal: Math.round(yTokenMax * t),
      secVal: secondaryFormat === 'currency' ? ySecMax * t : Math.round(ySecMax * t),
    }));

    const labelStride = Math.max(1, Math.ceil(safePoints.length / (isCompact ? 4 : 7)));

    return { coords, tokenLinePath, tokenAreaPath, secLinePath, yTicks, labelStride, stepX };
  }, [safePoints, plotW, plotH, padLeft, secondaryFormat, isCompact]);

  if (!computed || safePoints.length === 0) {
    return (
      <Empty className="rounded-lg border border-dashed bg-muted/50 p-6" style={{ height: `${height}px` }}>
        <div className="text-sm font-medium text-muted-foreground">{emptyText}</div>
      </Empty>
    );
  }

  const activeCoord = hoverIdx !== null && computed.coords[hoverIdx] ? computed.coords[hoverIdx] : null;
  const activePoint = activeCoord?.point ?? null;

  // 鼠标悬停、触屏点按都按横坐标选中最近的一天
  const selectNearestPoint = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = ((e.clientX - rect.left) / rect.width) * width;
    let nearest = 0;
    computed.coords.forEach((c, idx) => {
      if (Math.abs(c.x - x) < Math.abs(computed.coords[nearest].x - x)) nearest = idx;
    });
    setHoverIdx(nearest);
  };

  const formatSecTick = (v: number) =>
    secondaryFormat === 'currency'
      ? v === 0
        ? '¥0'
        : v < 10
          ? `¥${v.toFixed(1)}`
          : `¥${Math.round(v)}`
      : formatCompactNumber(v);

  return (
    <div className="relative w-full" ref={setContainerEl}>
      <div
        className="mb-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs"
      >
        <div className="flex flex-wrap items-center gap-3.5">
          <span className="inline-flex items-center gap-1.5 text-body">
            <span className="size-2.5 rounded-xs bg-linear-to-b from-chart-1 to-chart-1/45" />
            <span>Token 消耗（左轴）</span>
          </span>
          <span className="inline-flex items-center gap-1.5 text-body">
            <span className="h-[2.5px] w-3.5 rounded-xs" style={{ background: secondaryColor }} />
            <span>{secondaryLabel}（右轴）</span>
          </span>
        </div>

        {activePoint && (
          <div
            className="inline-flex min-h-5.5 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border bg-muted/50 px-2.5 py-0.5 text-muted-foreground tabular-nums"
          >
            <strong className="text-foreground">{activePoint.date}</strong>
            <span>
              Token <strong className="text-primary">{formatExactNumber(activePoint.tokens)}</strong>
            </span>
            {typeof activePoint.cost === 'number' && (
              <span>
                费用 <strong className="text-teal">{formatCost(activePoint.cost)}</strong>
              </span>
            )}
            {typeof activePoint.projects_created === 'number' && (
              <span>
                新建项目 <strong style={{ color: secondaryColor }}>{activePoint.projects_created}</strong>
              </span>
            )}
            {typeof activePoint.calls === 'number' && (
              <span>
                调用 <strong>{formatExactNumber(activePoint.calls)}</strong>
              </span>
            )}
            {typeof activePoint.active_users === 'number' && (
              <span>
                活跃成员 <strong>{activePoint.active_users}</strong>
              </span>
            )}
          </div>
        )}
      </div>

      <svg
        className="block h-auto w-full cursor-crosshair overflow-visible"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`每日 Token 消耗与${secondaryLabel}趋势图`}
        onPointerMove={(e) => {
          if (e.pointerType === 'mouse') selectNearestPoint(e);
        }}
        onPointerDown={selectNearestPoint}
        onPointerLeave={(e) => {
          // 触屏抬起手指也会触发 leave，保留点按选中的那一天
          if (e.pointerType === 'mouse') setHoverIdx(null);
        }}
      >
        <defs>
          {/* 渐变色标取 currentColor，颜色由 linearGradient 上的 text-chart-1 提供 */}
          <linearGradient id="bmAdminV2TokenArea" x1="0" y1="0" x2="0" y2="1" className="text-chart-1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.2" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {computed.yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={padLeft}
              y1={tick.y}
              x2={width - padRight}
              y2={tick.y}
              className={idx === 0 ? 'stroke-input' : 'stroke-border'}
              strokeDasharray={idx === 0 ? undefined : '3 3'}
              strokeWidth={1}
            />
            <text
              className="fill-muted-foreground tabular-nums"
              x={padLeft - 8}
              y={tick.y + 3.5}
              textAnchor="end"
              fontSize="10.5"
            >
              {formatCompactNumber(tick.tokenVal)}
            </text>
            <text
              className="tabular-nums"
              x={width - padRight + 8}
              y={tick.y + 3.5}
              textAnchor="start"
              fontSize="10.5"
              style={{ fill: secondaryColor }}
            >
              {formatSecTick(tick.secVal)}
            </text>
          </g>
        ))}

        <path d={computed.tokenAreaPath} fill="url(#bmAdminV2TokenArea)" />
        <path
          d={computed.tokenLinePath}
          fill="none"
          className="stroke-chart-1"
          strokeWidth={2.2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <path
          d={computed.secLinePath}
          fill="none"
          style={{ stroke: secondaryColor }}
          strokeWidth={2}
          strokeDasharray="4 2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        {activeCoord && (
          <line
            x1={activeCoord.x}
            y1={padTop}
            x2={activeCoord.x}
            y2={padTop + plotH}
            className="stroke-muted-foreground/70"
            strokeDasharray="3 3"
            strokeWidth={1}
          />
        )}

        {computed.coords.map((c, idx) => {
          const isHovered = hoverIdx === idx;
          const showLabel =
            idx === 0 || idx === computed.coords.length - 1 || idx % computed.labelStride === 0;
          const shortDate = c.point.date.length >= 10 ? c.point.date.slice(5) : c.point.date;
          return (
            <g key={c.point.date || idx}>
              {showLabel && (
                <text
                  x={c.x}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="10.5"
                  className={isHovered ? 'fill-foreground' : 'fill-muted-foreground'}
                  fontWeight={isHovered ? 600 : 400}
                >
                  {shortDate}
                </text>
              )}
              {(isHovered || computed.coords.length <= 16) && (
                <>
                  <circle
                    cx={c.x}
                    cy={c.yTokens}
                    r={isHovered ? 4.5 : 2.5}
                    className="fill-card stroke-chart-1"
                    strokeWidth={isHovered ? 2.4 : 1.7}
                  />
                  <circle
                    cx={c.x}
                    cy={c.ySec}
                    r={isHovered ? 4.2 : 2.2}
                    className="fill-card"
                    style={{ stroke: secondaryColor }}
                    strokeWidth={isHovered ? 2.2 : 1.6}
                  />
                </>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/* ==========================================================================
   2. 项目阶段分布条
   ========================================================================== */

// 依次对应已创建 → 已解读 → 已建大纲 → 编写中 → 已完成 → 已归档，冷色由蓝到青绿渐进；第二档取主色与青色的中间色
const STAGE_COLORS = [
  'var(--chart-1)',
  'color-mix(in srgb, var(--chart-1) 50%, var(--chart-3))',
  'var(--chart-3)',
  'var(--chart-2)',
  'var(--teal)',
  'var(--muted-foreground)',
];

export function StageDistributionBars({ stages }: { stages: AdminStageDistributionItem[] }) {
  const safeStages = Array.isArray(stages) ? stages : [];
  if (safeStages.length === 0) {
    return (
      <Empty className="px-4 py-8">
        <EmptyDescription>暂无阶段分布数据</EmptyDescription>
      </Empty>
    );
  }

  const maxCount = Math.max(1, ...safeStages.map((s) => s.count || 0));
  const totalBase = Math.max(1, safeStages.reduce((acc, s) => acc + (s.count || 0), 0));

  return (
    <div className="flex flex-col gap-3">
      {safeStages.map((stage, idx) => {
        const count = stage.count || 0;
        const barPct = Math.max(count > 0 ? 4 : 0, Math.round((count / maxCount) * 100));
        const sharePct = Math.round((count / totalBase) * 100);
        const color = STAGE_COLORS[idx % STAGE_COLORS.length];
        return (
          <div className="flex flex-col gap-1.5" key={stage.stage || idx}>
            <div
              className="flex items-center justify-between gap-2 text-xs"
            >
              <span className="inline-flex items-center gap-2 font-medium text-foreground">
                <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />
                <span>{stage.label || stage.stage}</span>
              </span>
              <span className="text-muted-foreground tabular-nums">
                <strong className="text-foreground">{formatExactNumber(count)}</strong> 个
                <span className="ml-1.5 text-muted-foreground">({sharePct}%)</span>
              </span>
            </div>
            <div
              className="h-1.75 overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full transition-[width] duration-260"
                style={{
                  width: `${barPct}%`,
                  background: `linear-gradient(90deg, ${color} 0%, color-mix(in srgb, ${color} 80%, transparent) 100%)`,
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   3. 水平占比条（成员产出 Top5、按业务环节用量拆解）
   ========================================================================== */

export interface ShareBarItem {
  key: string;
  label: string;
  sublabel?: string;
  value: number;
  displayValue: string;
  secondaryValue?: string;
  color?: string;
}

const SHARE_PALETTE = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-7)',
];

export function HorizontalShareBars({
  items,
  emptyText = '暂无分布数据',
  onSelect,
}: {
  items: ShareBarItem[];
  emptyText?: string;
  onSelect?: (key: string) => void;
}) {
  if (!items || items.length === 0) {
    return (
      <Empty className="px-3 py-6">
        <EmptyDescription className="text-xs">{emptyText}</EmptyDescription>
      </Empty>
    );
  }
  const total = Math.max(1, items.reduce((sum, item) => sum + Math.max(0, item.value || 0), 0));
  const maxVal = Math.max(1, ...items.map((item) => Math.max(0, item.value || 0)));

  return (
    <div className="flex flex-col gap-3">
      {items.map((item, idx) => {
        const val = Math.max(0, item.value || 0);
        const pctOfTotal = Math.round((val / total) * 1000) / 10;
        const barWidth = Math.max(val > 0 ? 3 : 0, Math.round((val / maxVal) * 100));
        const color = item.color || SHARE_PALETTE[idx % SHARE_PALETTE.length];
        return (
          <div
            className={cn('flex flex-col gap-1', onSelect ? 'cursor-pointer' : 'cursor-default')}
            key={item.key}
            onClick={onSelect ? () => onSelect(item.key) : undefined}
          >
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <span
                  className="truncate text-xs font-medium text-foreground"
                  title={item.label}
                >
                  {item.label}
                </span>
                {item.sublabel && (
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {item.sublabel}
                  </span>
                )}
              </div>
              <div
                className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
              >
                <strong className="text-foreground">{item.displayValue}</strong>
                {item.secondaryValue && (
                  <span className="ml-1.5 font-medium text-teal">
                    {item.secondaryValue}
                  </span>
                )}
                <span className="ml-1.5 text-muted-foreground">{pctOfTotal}%</span>
              </div>
            </div>
            <svg width="100%" height="6" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0" y="0" width="100" height="6" rx="3" className="fill-muted" />
              <rect x="0" y="0" width={barWidth} height="6" rx="3" style={{ fill: color }} />
            </svg>
          </div>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   4. 轻量迷你趋势折线（成员详情抽屉）
   ========================================================================== */

export function MiniSparkline({
  values,
  color = 'var(--chart-1)',
  height = 46,
}: {
  values: number[];
  color?: string;
  height?: number;
}) {
  const width = 280;
  if (!values || values.length === 0) {
    return (
      <div className="flex items-center text-xs text-muted-foreground" style={{ height: `${height}px` }}>
        暂无日趋势数据
      </div>
    );
  }
  const max = Math.max(1, ...values);
  const pad = 4;
  const stepX = values.length > 1 ? (width - pad * 2) / (values.length - 1) : 0;
  const pts = values.map((v, i) => {
    const x = values.length > 1 ? pad + i * stepX : width / 2;
    const y = pad + (height - pad * 2) * (1 - Math.max(0, v) / max);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const areaPts = `${pad},${height - pad} ${pts.join(' ')} ${values.length > 1 ? width - pad : width / 2},${height - pad}`;

  return (
    <svg className="block w-full" viewBox={`0 0 ${width} ${height}`} style={{ height: `${height}px` }} aria-hidden="true">
      <polygon points={areaPts} style={{ fill: color }} fillOpacity="0.12" />
      <polyline
        points={pts.join(' ')}
        fill="none"
        style={{ stroke: color }}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
