import { useEffect, useMemo, useState } from 'react';
import type { AdminStageDistributionItem } from '../../services/api';
import { formatCompactNumber, formatCost, formatExactNumber } from './adminFormatters';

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
  secondaryColor = '#059669',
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
      <div
        className="bm-empty"
        style={{
          height: `${height}px`,
          padding: '24px',
          background: 'var(--color-surface-subtle)',
          borderRadius: '10px',
          border: '1px dashed var(--color-border)',
        }}
      >
        <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text-secondary)' }}>{emptyText}</div>
      </div>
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
    <div ref={setContainerEl} style={{ position: 'relative', width: '100%' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '10px',
          marginBottom: '10px',
          fontSize: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--color-text-body)' }}>
            <span
              style={{
                width: '10px',
                height: '10px',
                borderRadius: '3px',
                background: 'linear-gradient(180deg, #2563eb 0%, #93c5fd 100%)',
              }}
            />
            <span>Token 消耗（左轴）</span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--color-text-body)' }}>
            <span style={{ width: '14px', height: '2.5px', borderRadius: '2px', background: secondaryColor }} />
            <span>{secondaryLabel}（右轴）</span>
          </span>
        </div>

        {activePoint && (
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '4px 10px',
              minHeight: '22px',
              padding: '2px 10px',
              borderRadius: '10px',
              background: 'var(--color-surface-subtle)',
              border: '1px solid var(--color-border)',
              fontVariantNumeric: 'tabular-nums',
              color: 'var(--color-text-secondary)',
            }}
          >
            <strong style={{ color: 'var(--color-text)' }}>{activePoint.date}</strong>
            <span>
              Token <strong style={{ color: '#2563eb' }}>{formatExactNumber(activePoint.tokens)}</strong>
            </span>
            {typeof activePoint.cost === 'number' && (
              <span>
                费用 <strong style={{ color: '#0f766e' }}>{formatCost(activePoint.cost)}</strong>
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
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible', cursor: 'crosshair' }}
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
          <linearGradient id="bmAdminV2TokenArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563eb" stopOpacity="0.2" />
            <stop offset="100%" stopColor="#2563eb" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {computed.yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={padLeft}
              y1={tick.y}
              x2={width - padRight}
              y2={tick.y}
              stroke={idx === 0 ? '#cbd5e1' : '#e2e8f0'}
              strokeDasharray={idx === 0 ? undefined : '3 3'}
              strokeWidth={1}
            />
            <text
              x={padLeft - 8}
              y={tick.y + 3.5}
              textAnchor="end"
              fontSize="10.5"
              fill="#64748b"
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {formatCompactNumber(tick.tokenVal)}
            </text>
            <text
              x={width - padRight + 8}
              y={tick.y + 3.5}
              textAnchor="start"
              fontSize="10.5"
              fill={secondaryColor}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {formatSecTick(tick.secVal)}
            </text>
          </g>
        ))}

        <path d={computed.tokenAreaPath} fill="url(#bmAdminV2TokenArea)" />
        <path
          d={computed.tokenLinePath}
          fill="none"
          stroke="#2563eb"
          strokeWidth={2.2}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <path
          d={computed.secLinePath}
          fill="none"
          stroke={secondaryColor}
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
            stroke="#94a3b8"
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
                  fill={isHovered ? '#0f172a' : '#64748b'}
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
                    fill="#ffffff"
                    stroke="#2563eb"
                    strokeWidth={isHovered ? 2.4 : 1.7}
                  />
                  <circle
                    cx={c.x}
                    cy={c.ySec}
                    r={isHovered ? 4.2 : 2.2}
                    fill="#ffffff"
                    stroke={secondaryColor}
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

const STAGE_COLORS = ['#2563eb', '#0284c7', '#0891b2', '#059669', '#0f766e', '#64748b'];

export function StageDistributionBars({ stages }: { stages: AdminStageDistributionItem[] }) {
  const safeStages = Array.isArray(stages) ? stages : [];
  if (safeStages.length === 0) {
    return (
      <div className="bm-empty" style={{ padding: '28px 16px' }}>
        <span style={{ fontSize: '13px', color: 'var(--color-text-muted)' }}>暂无阶段分布数据</span>
      </div>
    );
  }

  const maxCount = Math.max(1, ...safeStages.map((s) => s.count || 0));
  const totalBase = Math.max(1, safeStages.reduce((acc, s) => acc + (s.count || 0), 0));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {safeStages.map((stage, idx) => {
        const count = stage.count || 0;
        const barPct = Math.max(count > 0 ? 4 : 0, Math.round((count / maxCount) * 100));
        const sharePct = Math.round((count / totalBase) * 100);
        const color = STAGE_COLORS[idx % STAGE_COLORS.length];
        return (
          <div key={stage.stage || idx} style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                fontSize: '12.5px',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '7px', fontWeight: 500, color: 'var(--color-text)' }}>
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    background: color,
                    flexShrink: 0,
                  }}
                />
                <span>{stage.label || stage.stage}</span>
              </span>
              <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)' }}>
                <strong style={{ color: 'var(--color-text)' }}>{formatExactNumber(count)}</strong> 个
                <span style={{ color: 'var(--color-text-muted)', marginLeft: '6px' }}>({sharePct}%)</span>
              </span>
            </div>
            <div
              style={{
                height: '7px',
                borderRadius: '999px',
                background: 'var(--color-surface-muted)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${barPct}%`,
                  height: '100%',
                  borderRadius: '999px',
                  background: `linear-gradient(90deg, ${color} 0%, ${color}cc 100%)`,
                  transition: 'width 260ms ease',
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

const SHARE_PALETTE = ['#2563eb', '#059669', '#0891b2', '#7c3aed', '#d97706', '#475569'];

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
      <div className="bm-empty" style={{ padding: '24px 12px', fontSize: '12.5px' }}>
        {emptyText}
      </div>
    );
  }
  const total = Math.max(1, items.reduce((sum, item) => sum + Math.max(0, item.value || 0), 0));
  const maxVal = Math.max(1, ...items.map((item) => Math.max(0, item.value || 0)));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '11px' }}>
      {items.map((item, idx) => {
        const val = Math.max(0, item.value || 0);
        const pctOfTotal = Math.round((val / total) * 1000) / 10;
        const barWidth = Math.max(val > 0 ? 3 : 0, Math.round((val / maxVal) * 100));
        const color = item.color || SHARE_PALETTE[idx % SHARE_PALETTE.length];
        return (
          <div
            key={item.key}
            onClick={onSelect ? () => onSelect(item.key) : undefined}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              cursor: onSelect ? 'pointer' : 'default',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
              <div style={{ minWidth: 0, flex: 1, display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span
                  style={{
                    fontSize: '12.5px',
                    fontWeight: 500,
                    color: 'var(--color-text)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={item.label}
                >
                  {item.label}
                </span>
                {item.sublabel && (
                  <span style={{ fontSize: '11.5px', color: 'var(--color-text-muted)', flexShrink: 0 }}>
                    {item.sublabel}
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: '12px',
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--color-text-secondary)',
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                }}
              >
                <strong style={{ color: 'var(--color-text)' }}>{item.displayValue}</strong>
                {item.secondaryValue && (
                  <span style={{ color: '#0f766e', marginLeft: '6px', fontWeight: 500 }}>
                    {item.secondaryValue}
                  </span>
                )}
                <span style={{ color: 'var(--color-text-muted)', marginLeft: '6px' }}>{pctOfTotal}%</span>
              </div>
            </div>
            <svg width="100%" height="6" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0" y="0" width="100" height="6" rx="3" fill="#f1f5f9" />
              <rect x="0" y="0" width={barWidth} height="6" rx="3" fill={color} />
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
  color = '#2563eb',
  height = 46,
}: {
  values: number[];
  color?: string;
  height?: number;
}) {
  const width = 280;
  if (!values || values.length === 0) {
    return (
      <div style={{ height: `${height}px`, display: 'flex', alignItems: 'center', fontSize: '12px', color: 'var(--color-text-muted)' }}>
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
    <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: `${height}px`, display: 'block' }} aria-hidden="true">
      <polygon points={areaPts} fill={color} fillOpacity="0.12" />
      <polyline points={pts.join(' ')} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
