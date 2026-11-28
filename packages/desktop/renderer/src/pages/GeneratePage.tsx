import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  PenTool,
  Loader2,
  ListTree,
  FileText,
  AlertTriangle,
  Shield,
  Play,
  Square,
  ChevronRight,
  ChevronDown,
  GripVertical,
  Plus,
  Trash2,
  Edit3,
  Check,
  X,
  ImageIcon,
  Copy,
  CheckCircle2,
  Info,
  ArrowRight,
  Settings,
  Sparkles,
  Save,
  RefreshCw,
  BookOpen,
  Eye,
  Layers,
  Target,
} from 'lucide-react';
import {
  generateApi,
  projectApi,
  aiImageApi,
  getApiErrorMessage,
  type OutlineNode,
  type GateInfo,
  type ChapterInfo,
  type ChapterHints,
  type AiImageProviderItem,
  type AiImageActiveBinding,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import StepHeader from '../components/common/StepHeader';

const STRUCTURE_TEMPLATES = [
  { key: 'bid_letter', label: '投标函', desc: '投标函 + 授权书 + 承诺书' },
  { key: 'qualification', label: '资格审查', desc: '营业执照 + 资质 + 业绩 + 人员' },
  { key: 'technical', label: '技术标', desc: '方案 + 实施 + 质量 + 安全 + 售后' },
  { key: 'commercial', label: '商务标', desc: '报价 + 预算 + 成本分析' },
  { key: 'service', label: '售后服务', desc: '服务承诺 + 培训 + 应急 + 质保' },
];

const QUICK_REVISION_CHIPS = [
  '强化评分细则逐点响应',
  '增加 ★/▲ 参数点对点响应表',
  '补充具体实施步骤与里程碑',
  '精简通用套话、突出量化承诺',
  '扩充技术细节与篇幅',
];

function CopyableJson({ data, maxheight = '200px' }: { data: unknown; maxheight?: string }) {
  const [copied, setCopied] = useState(false);
  const jsonStr = JSON.stringify(data, null, 2);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonStr);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = jsonStr;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };
  return (
    <div style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={handleCopy}
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          zIndex: 1,
          padding: '4px 8px',
          background: copied ? '#ecfdf5' : 'white',
          border: `1px solid ${copied ? '#a7f3d0' : 'var(--color-border)'}`,
          borderRadius: '4px',
          cursor: 'pointer',
          fontSize: '11px',
          display: 'flex',
          alignItems: 'center',
          gap: '4px',
          color: copied ? '#059669' : '#64748b',
        }}
      >
        {copied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
        {copied ? '已复制' : '复制'}
      </button>
      <pre
        style={{
          background: '#f8fafc',
          padding: '12px',
          borderRadius: '8px',
          fontSize: '11px',
          overflow: 'auto',
          maxHeight: maxheight,
          marginTop: '8px',
          paddingRight: '60px',
        }}
      >
        {jsonStr}
      </pre>
    </div>
  );
}

function asRecordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return item as Record<string, unknown>;
    }
    return { content: String(item ?? '') };
  });
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      return String(v).trim();
    }
  }
  return '';
}

function collectOutlineTitles(nodes: OutlineNode[]): Set<string> {
  const titles = new Set<string>();
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      if (node.title) titles.add(node.title.trim().toLowerCase());
      if (node.children && node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return titles;
}

/** 递归确保大纲节点均具备唯一 id 与规范的 children/level，避免持久化回载后 id 缺失导致编辑冲突 */
function normalizeOutlineNodes(
  rawNodes: OutlineNode[],
  prefix: string = 'node',
  depth: number = 1,
): OutlineNode[] {
  const seenIds = new Set<string>();
  const walk = (list: OutlineNode[], level: number, pathPrefix: string): OutlineNode[] => {
    return list.map((node, idx) => {
      const candidate = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : '';
      let safeId = candidate;
      if (!safeId || seenIds.has(safeId)) {
        safeId = `${pathPrefix}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
      }
      seenIds.add(safeId);
      const children = Array.isArray(node.children)
        ? walk(node.children, level + 1, `${pathPrefix}_${idx}`)
        : [];
      return {
        ...node,
        id: safeId,
        title: (node.title || '').trim() || `未命名章节 ${idx + 1}`,
        level: typeof node.level === 'number' && node.level > 0 ? node.level : level,
        children,
      };
    });
  };
  return walk(rawNodes, depth, prefix);
}

function parseCoverageRate(coverage: Record<string, unknown> | null): number | null {
  if (!coverage) return null;
  const cData =
    coverage.data && typeof coverage.data === 'object' && !Array.isArray(coverage.data)
      ? (coverage.data as Record<string, unknown>)
      : coverage;
  if (cData.coverage_rate === undefined || cData.coverage_rate === null) return null;
  const num = parseFloat(String(cData.coverage_rate).replace('%', ''));
  return Number.isFinite(num) ? num : null;
}

/** 从评分覆盖诊断结果建立「章节标题 -> 关联评分项名称列表」映射，便于大纲树直接展示评分名称 */
function buildSectionScoreMap(scoreCoverage: Record<string, unknown> | null): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!scoreCoverage) return map;
  const cData =
    scoreCoverage.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
      ? (scoreCoverage.data as Record<string, unknown>)
      : scoreCoverage;
  const coveredRaw = asRecordList(cData.covered_detail);
  for (const row of coveredRaw) {
    const sec = pickString(row, 'matched_section', 'section');
    const scoreItem = pickString(row, 'score_item', 'item', 'name');
    if (!sec || !scoreItem) continue;
    const key = sec.trim().toLowerCase();
    const list = map.get(key) || [];
    if (!list.includes(scoreItem)) list.push(scoreItem);
    map.set(key, list);
  }
  return map;
}

interface CoverageRow {
  key: string;
  covered: boolean;
  category: string;
  score_item: string;
  score: string;
  criteria: string;
  matched_section: string;
  suggested_section: string;
  suggestion: string;
}

function ScoreCoveragePanel({
  scoreCoverage,
  outlineNodes,
  syncing,
  feedbackMsg,
  onAddSectionToOutline,
  onAddAllUncovered,
}: {
  scoreCoverage: Record<string, unknown>;
  outlineNodes: OutlineNode[];
  syncing: boolean;
  feedbackMsg: string;
  onAddSectionToOutline: (title: string, scoreItem: string) => Promise<void>;
  onAddAllUncovered: (items: Array<{ title: string; scoreItem: string }>) => Promise<void>;
}) {
  const [filter, setFilter] = useState<'all' | 'uncovered' | 'covered'>('all');

  const cData: Record<string, unknown> =
    scoreCoverage?.data && typeof scoreCoverage.data === 'object' && !Array.isArray(scoreCoverage.data)
      ? (scoreCoverage.data as Record<string, unknown>)
      : scoreCoverage;

  const existingTitles = collectOutlineTitles(outlineNodes);

  const uncoveredRaw = asRecordList(cData.uncovered_detail);
  const coveredRaw = asRecordList(cData.covered_detail);

  const uncoveredRows: CoverageRow[] = uncoveredRaw.map((item, idx) => ({
    key: `uncov-${idx}`,
    covered: false,
    category: pickString(item, 'category', 'type'),
    score_item: pickString(item, 'score_item', 'item', 'name') || `未命名评分项 ${idx + 1}`,
    score:
      item.score !== undefined && item.score !== null && String(item.score) !== ''
        ? String(item.score)
        : '0',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: '',
    suggested_section: pickString(item, 'suggested_section'),
    suggestion: pickString(item, 'suggestion'),
  }));

  let coveredRows: CoverageRow[] = coveredRaw.map((item, idx) => ({
    key: `cov-${idx}`,
    covered: true,
    category: pickString(item, 'category', 'type'),
    score_item: pickString(item, 'score_item', 'item', 'name') || `评分项 ${idx + 1}`,
    score:
      item.score !== undefined && item.score !== null && String(item.score) !== ''
        ? String(item.score)
        : '0',
    criteria: pickString(item, 'criteria', 'full_score_criteria', 'scoring_criteria', 'description'),
    matched_section: pickString(item, 'matched_section', 'section'),
    suggested_section: '',
    suggestion: pickString(item, 'suggestion'),
  }));

  if (
    coveredRows.length === 0 &&
    uncoveredRows.length === 0 &&
    cData.coverage_map &&
    typeof cData.coverage_map === 'object' &&
    !Array.isArray(cData.coverage_map)
  ) {
    coveredRows = Object.entries(cData.coverage_map as Record<string, unknown>).map(([k, v], idx) => ({
      key: `map-${idx}`,
      covered: true,
      category: '',
      score_item: k,
      score: '-',
      criteria: '',
      matched_section: String(v ?? ''),
      suggested_section: '',
      suggestion: '',
    }));
  }

  const allRows: CoverageRow[] = [...uncoveredRows, ...coveredRows];
  const filteredRows = allRows.filter((row) => {
    if (filter === 'uncovered') return !row.covered;
    if (filter === 'covered') return row.covered;
    return true;
  });

  const coverageRateNum = parseFloat(String(cData.coverage_rate ?? '0').replace('%', '')) || 0;
  const coveredScore = parseFloat(String(cData.covered_score ?? 0)) || 0;
  const totalScore = parseFloat(String(cData.total_score ?? 0)) || 0;
  const missingScore = Math.max(0, Number((totalScore - coveredScore).toFixed(1)));
  const coveredItemsCount = coveredRows.length || Number(cData.covered_items ?? 0);
  const uncoveredItemsCount = uncoveredRows.length || Number(cData.uncovered_items ?? 0);
  const totalItemsCount =
    allRows.length || Number(cData.total_items ?? coveredItemsCount + uncoveredItemsCount);

  const rateColor = coverageRateNum >= 90 ? '#059669' : coverageRateNum >= 70 ? '#d97706' : '#dc2626';

  const pendingToAdd = uncoveredRows.filter((row) => {
    const targetTitle = (row.suggested_section || row.score_item).trim().toLowerCase();
    return targetTitle !== '' && !existingTitles.has(targetTitle);
  });

  return (
    <div>
      {/* 顶部统计卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '12px', marginBottom: '14px' }}>
        <div
          style={{
            padding: '12px 14px',
            background: coverageRateNum >= 90 ? '#ecfdf5' : coverageRateNum >= 70 ? '#fffbeb' : '#fef2f2',
            border: `1px solid ${coverageRateNum >= 90 ? '#a7f3d0' : coverageRateNum >= 70 ? '#fde68a' : '#fecaca'}`,
            borderRadius: '8px',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: '24px', fontWeight: 700, color: rateColor }}>
            {String(cData.coverage_rate ?? '0').replace('%', '')}%
          </div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
            大纲评分覆盖率
          </div>
          <div style={{ marginTop: '8px', height: '5px', background: 'rgba(148,163,184,0.2)', borderRadius: '999px', overflow: 'hidden' }}>
            <div
              style={{
                width: `${Math.min(100, Math.max(0, coverageRateNum))}%`,
                height: '100%',
                background: rateColor,
                transition: 'width 0.35s ease',
              }}
            />
          </div>
        </div>
        <div style={{ padding: '12px 14px', background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '8px', textAlign: 'center' }}>
          <div style={{ fontSize: '22px', fontWeight: 700, color: '#1d4ed8' }}>
            {coveredScore}{' '}
            <span style={{ fontSize: '14px', fontWeight: 500, color: '#64748b' }}>/ {totalScore}</span>
          </div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
            已承接分值 / 总分值
          </div>
          {missingScore > 0 ? (
            <div style={{ fontSize: '11px', color: '#dc2626', marginTop: '4px', fontWeight: 600 }}>
              缺漏风险分：{missingScore} 分
            </div>
          ) : (
            <div style={{ fontSize: '11px', color: '#059669', marginTop: '4px', fontWeight: 600 }}>
              全部分值已承接
            </div>
          )}
        </div>
        <div style={{ padding: '12px 14px', background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '8px', textAlign: 'center' }}>
          <div style={{ fontSize: '24px', fontWeight: 700, color: '#059669' }}>
            {coveredItemsCount}{' '}
            <span style={{ fontSize: '14px', fontWeight: 500, color: '#64748b' }}>/ {totalItemsCount}</span>
          </div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
            已覆盖评分项
          </div>
        </div>
        <div
          style={{
            padding: '12px 14px',
            background: uncoveredItemsCount > 0 ? '#fef2f2' : '#f8fafc',
            border: `1px solid ${uncoveredItemsCount > 0 ? '#fecaca' : 'var(--color-border)'}`,
            borderRadius: '8px',
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: '24px', fontWeight: 700, color: uncoveredItemsCount > 0 ? '#dc2626' : '#059669' }}>
            {uncoveredItemsCount}
          </div>
          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '2px' }}>
            未覆盖（漏分预警）
          </div>
        </div>
      </div>

      {/* 实时补齐反馈条 */}
      {feedbackMsg && (
        <div
          style={{
            marginBottom: '12px',
            padding: '10px 14px',
            background: '#ecfdf5',
            border: '1px solid #a7f3d0',
            borderRadius: '8px',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontSize: '12px',
            color: '#065f46',
            fontWeight: 500,
          }}
        >
          <CheckCircle2 size={15} color="#059669" style={{ flexShrink: 0 }} />
          <span>{feedbackMsg}</span>
        </div>
      )}

      {/* 筛选栏 + 一键补齐按钮 */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '10px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {(
            [
              { key: 'all' as const, label: `全部 (${allRows.length})`, activeBg: '#1e293b', activeColor: 'white' },
              { key: 'uncovered' as const, label: `未覆盖·漏分预警 (${uncoveredRows.length})`, activeBg: '#dc2626', activeColor: 'white' },
              { key: 'covered' as const, label: `已覆盖 (${coveredRows.length})`, activeBg: '#059669', activeColor: 'white' },
            ]
          ).map((btn) => (
            <button
              key={btn.key}
              type="button"
              onClick={() => setFilter(btn.key)}
              style={{
                padding: '5px 12px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 500,
                cursor: 'pointer',
                border: filter === btn.key ? `1px solid ${btn.activeBg}` : '1px solid var(--color-border)',
                background: filter === btn.key ? btn.activeBg : 'white',
                color: filter === btn.key ? btn.activeColor : 'var(--color-text-secondary)',
              }}
            >
              {btn.label}
            </button>
          ))}
        </div>

        {uncoveredRows.length > 0 && (
          <button
            type="button"
            onClick={() => {
              const items = pendingToAdd.map((r) => ({
                title: (r.suggested_section || r.score_item).trim(),
                scoreItem: r.score_item,
              }));
              void onAddAllUncovered(items);
            }}
            disabled={syncing || pendingToAdd.length === 0}
            style={{
              padding: '6px 14px',
              background: syncing || pendingToAdd.length === 0 ? '#e2e8f0' : '#dc2626',
              color: syncing || pendingToAdd.length === 0 ? '#64748b' : 'white',
              border: 'none',
              borderRadius: '6px',
              cursor: syncing || pendingToAdd.length === 0 ? 'not-allowed' : 'pointer',
              fontSize: '12px',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
            }}
          >
            {syncing ? <Loader2 size={13} className="animate-spin" /> : <Plus size={14} />}
            {syncing
              ? '补齐并重算覆盖率中...'
              : pendingToAdd.length === 0
              ? '缺失章节已全部加入大纲'
              : `一键补齐全部缺失章节 (${pendingToAdd.length})`}
          </button>
        )}
      </div>

      {/* 评分细则 ↔ 投标大纲逐项对照表 */}
      {filteredRows.length > 0 ? (
        <div style={{ overflowX: 'auto', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-secondary)' }}>
                <th style={{ padding: '10px', width: '88px', fontWeight: 600 }}>状态</th>
                <th style={{ padding: '10px', width: '84px', fontWeight: 600 }}>类别</th>
                <th style={{ padding: '10px', width: '160px', fontWeight: 600 }}>评分项名称</th>
                <th style={{ padding: '10px', width: '68px', fontWeight: 600 }}>分值</th>
                <th style={{ padding: '10px', fontWeight: 600 }}>评分标准要求</th>
                <th style={{ padding: '10px', width: '210px', fontWeight: 600 }}>对应大纲章节 / 建议补充章节</th>
                <th style={{ padding: '10px', width: '116px', fontWeight: 600, textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((row) => {
                const targetTitle = (row.suggested_section || row.score_item).trim();
                const alreadyInOutline = !row.covered && existingTitles.has(targetTitle.toLowerCase());

                return (
                  <tr
                    key={row.key}
                    style={{
                      borderBottom: '1px solid #f1f5f9',
                      background: row.covered ? 'white' : '#fffafa',
                    }}
                  >
                    <td style={{ padding: '10px', verticalAlign: 'top' }}>
                      {row.covered ? (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 600,
                            background: '#ecfdf5',
                            color: '#059669',
                            border: '1px solid #a7f3d0',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <CheckCircle2 size={11} /> 已覆盖
                        </span>
                      ) : (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            fontWeight: 600,
                            background: '#fef2f2',
                            color: '#dc2626',
                            border: '1px solid #fecaca',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <AlertTriangle size={11} /> 未覆盖
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '10px', verticalAlign: 'top' }}>
                      {row.category ? (
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '2px 7px',
                            borderRadius: '4px',
                            fontSize: '11px',
                            background: '#f1f5f9',
                            color: '#334155',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {row.category}
                        </span>
                      ) : (
                        <span style={{ color: '#94a3b8' }}>-</span>
                      )}
                    </td>
                    <td style={{ padding: '10px', fontWeight: 600, color: 'var(--color-text)', lineHeight: 1.5, verticalAlign: 'top' }}>
                      {row.score_item}
                    </td>
                    <td style={{ padding: '10px', verticalAlign: 'top' }}>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 7px',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontWeight: 700,
                          background: '#eff6ff',
                          color: '#1d4ed8',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {row.score === '-' ? '-' : `${row.score}分`}
                      </span>
                    </td>
                    <td style={{ padding: '10px', color: 'var(--color-text-secondary)', lineHeight: 1.55, verticalAlign: 'top' }}>
                      {row.criteria || <span style={{ color: '#94a3b8' }}>-</span>}
                    </td>
                    <td style={{ padding: '10px', verticalAlign: 'top', lineHeight: 1.5 }}>
                      {row.covered ? (
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 8px',
                            borderRadius: '6px',
                            background: '#eff6ff',
                            color: '#1e40af',
                            border: '1px solid #dbeafe',
                            fontWeight: 500,
                          }}
                        >
                          {row.matched_section || '已匹配大纲章节'}
                        </span>
                      ) : (
                        <div>
                          <div style={{ color: '#b45309', fontWeight: 600 }}>建议章节：{targetTitle}</div>
                          {row.suggestion && (
                            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '3px' }}>{row.suggestion}</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ padding: '10px', verticalAlign: 'top', textAlign: 'center' }}>
                      {row.covered ? (
                        <span style={{ fontSize: '11px', color: '#059669', fontWeight: 500 }}>已覆盖</span>
                      ) : alreadyInOutline ? (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                            fontSize: '11px',
                            color: '#059669',
                            background: '#ecfdf5',
                            padding: '3px 8px',
                            borderRadius: '6px',
                            border: '1px solid #a7f3d0',
                            fontWeight: 500,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Check size={12} /> 已在大纲中
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={syncing || !targetTitle}
                          onClick={() => void onAddSectionToOutline(targetTitle, row.score_item)}
                          style={{
                            padding: '4px 10px',
                            background: syncing ? '#94a3b8' : '#2563eb',
                            color: 'white',
                            border: 'none',
                            borderRadius: '6px',
                            cursor: syncing ? 'not-allowed' : 'pointer',
                            fontSize: '11px',
                            fontWeight: 500,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <Plus size={12} /> 补齐到大纲
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div
          style={{
            padding: '28px',
            textAlign: 'center',
            color: 'var(--color-text-secondary)',
            fontSize: '13px',
            background: '#f8fafc',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
          }}
        >
          {filter === 'uncovered' ? '太棒了！当前大纲已覆盖全部评分项。' : '当前筛选条件下无数据'}
        </div>
      )}

      <details style={{ marginTop: '12px' }}>
        <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
          查看覆盖诊断原始 JSON
        </summary>
        <CopyableJson data={scoreCoverage} maxheight="220px" />
      </details>
    </div>
  );
}

export default function GeneratePage() {
  const navigate = useNavigate();
  const { currentProjectId } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const [activeSection, setActiveSection] = useState<'outline' | 'generate' | 'gate'>('outline');
  const [error, setError] = useState<string>('');

  // Tab 1: Outline & Template Library & Live Score Coverage
  const [loading, setLoading] = useState(false);
  const [generatingProgress, setGeneratingProgress] = useState<string>('');
  const [outlineMode, setOutlineMode] = useState<string>('aligned');
  const [outlineNodes, setOutlineNodes] = useState<OutlineNode[]>([]);
  const [outlineResult, setOutlineResult] = useState<Record<string, unknown> | null>(null);
  const [outlineBasis, setOutlineBasis] = useState<{
    mode: string;
    scoringItems: Array<{ category: string; item: string; score: unknown }>;
    matchedCount: number;
    totalItems: number;
  } | null>(null);
  const [outlineDirty, setOutlineDirty] = useState(false);
  const [outlineSaving, setOutlineSaving] = useState(false);
  const [outlineSaveMsg, setOutlineSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [editingNode, setEditingNode] = useState<string | null>(null);
  const [editText, setEditText] = useState<string>('');

  // Standard directory template drawer inside Tab 1
  const [showTemplateDrawer, setShowTemplateDrawer] = useState(false);
  const [structureLoadingKey, setStructureLoadingKey] = useState<string | null>(null);
  const [showOverwriteConfirm, setShowOverwriteConfirm] = useState(false);
  const [overwriteMsg, setOverwriteMsg] = useState<string>('');
  const [pendingStructureType, setPendingStructureType] = useState<string | null>(null);

  // Live Score Coverage inside Tab 1
  const [scoreCoverage, setScoreCoverage] = useState<Record<string, unknown> | null>(null);
  const [coverageStatus, setCoverageStatus] = useState<'idle' | 'loading' | 'ready' | 'no_matrix' | 'error'>('idle');
  const [coverageInfoMsg, setCoverageInfoMsg] = useState<string>('');
  const [coverageSyncing, setCoverageSyncing] = useState(false);
  const [coverageFeedbackMsg, setCoverageFeedbackMsg] = useState<string>('');
  const coverageSeqRef = useRef(0);

  // Tab 2: Master-Detail Chapter Writing & Revision Workbench
  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [selectedChapterId, setSelectedChapterId] = useState<string>('');
  const [genMode, setGenMode] = useState<string>('A');
  const [chapterLoading, setChapterLoading] = useState(false);
  const [streamContent, setStreamContent] = useState<string>('');
  const [chapterSupplement, setChapterSupplement] = useState<string>('');
  const [chapterHints, setChapterHints] = useState<ChapterHints | null>(null);
  const [chapterHasIllustration, setChapterHasIllustration] = useState(false);
  const [hintsExpanded, setHintsExpanded] = useState(false);
  const [contentDirty, setContentDirty] = useState(false);
  const [supplementDirty, setSupplementDirty] = useState(false);
  const [manualEditMode, setManualEditMode] = useState(false);
  const [chapterSaving, setChapterSaving] = useState(false);
  const [supplementSaving, setSupplementSaving] = useState(false);
  const [chapterSaveMsg, setChapterSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [revisionInstruction, setRevisionInstruction] = useState<string>('');
  const [contentCopied, setContentCopied] = useState(false);

  // Streaming & Batch Generation (POST SSE + AbortController)
  const [isStreaming, setIsStreaming] = useState(false);
  const isStreamingRef = useRef(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const chapterLoadSeqRef = useRef(0);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ index: number; total: number; title: string } | null>(null);
  const batchAbortRef = useRef(false);
  const manualEditorRef = useRef<HTMLTextAreaElement | null>(null);

  // AI Illustration Controls (collapsible inside Tab 2)
  const [showIllustrationConfig, setShowIllustrationConfig] = useState(false);
  const [aiImagePrompt, setAiImagePrompt] = useState('');
  const [aiImageProvider, setAiImageProvider] = useState('');
  const [aiImageProviders, setAiImageProviders] = useState<AiImageProviderItem[]>([]);
  const [aiImageActiveBinding, setAiImageActiveBinding] = useState<AiImageActiveBinding | null>(null);
  const [aiImageProvidersLoading, setAiImageProvidersLoading] = useState(false);
  const aiImageDefaultsSyncedRef = useRef(false);
  const [aiImageSize, setAiImageSize] = useState('landscape_16_9');
  const [aiImageLoading, setAiImageLoading] = useState(false);
  const [aiImageResult, setAiImageResult] = useState<string>('');
  const [aiImageHistory, setAiImageHistory] = useState<Array<{ prompt: string; url: string; timestamp: number }>>([]);
  const [enableIllustration, setEnableIllustration] = useState(false);
  const [removeWatermark, setRemoveWatermark] = useState(true);

  // Secondary Gate Review
  const [gates, setGates] = useState<GateInfo[]>([]);

  const sectionScoreMap = useMemo(() => buildSectionScoreMap(scoreCoverage), [scoreCoverage]);
  const liveCoverageRate = useMemo(() => parseCoverageRate(scoreCoverage), [scoreCoverage]);

  const completedChaptersCount = useMemo(
    () => chapters.filter((c) => c.status === 'generated').length,
    [chapters],
  );
  const totalGeneratedWords = useMemo(
    () => chapters.reduce((sum, c) => sum + (c.word_count || 0), 0),
    [chapters],
  );
  const selectedChapter = useMemo(
    () => chapters.find((c) => c.id === selectedChapterId) || null,
    [chapters, selectedChapterId],
  );

  // Unmount cleanup
  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      isStreamingRef.current = false;
    };
  }, []);

  const loadAiImageProviders = useCallback(async () => {
    setAiImageProvidersLoading(true);
    try {
      const res = await aiImageApi.listProviders();
      const list = Array.isArray(res.data?.providers) ? res.data.providers : [];
      const active = res.data?.active_binding || null;
      setAiImageProviders(list);
      setAiImageActiveBinding(active);
      if (!aiImageDefaultsSyncedRef.current && active) {
        aiImageDefaultsSyncedRef.current = true;
        if (active.default_size) {
          setAiImageSize(active.default_size);
        }
        if (typeof active.remove_watermark === 'boolean') {
          setRemoveWatermark(active.remove_watermark);
        }
      }
      setAiImageProvider((prev) => {
        if (!prev) return '';
        return list.some((p) => p.id === prev) ? prev : '';
      });
    } catch (e) {
      console.error('加载 AI 配图供应商失败', e);
    } finally {
      setAiImageProvidersLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAiImageProviders();
  }, [loadAiImageProviders]);

  useEffect(() => {
    if (activeSection === 'generate') {
      void loadAiImageProviders();
    }
  }, [activeSection, loadAiImageProviders]);

  const loadGates = useCallback(async (projectId: string) => {
    if (!projectId) return;
    try {
      const res = await projectApi.listGates(projectId);
      setGates(res.data.gates || []);
    } catch (e) {
      console.error('加载闸门信息失败', e);
    }
  }, []);

  const loadChapters = useCallback(async (projectId: string) => {
    if (!projectId) return;
    try {
      const res = await generateApi.listChapters(projectId);
      const list = res.data?.chapters || [];
      setChapters(list);
      setSelectedChapterId((prev) => {
        if (prev && list.some((c) => c.id === prev)) return prev;
        return list[0]?.id || '';
      });
    } catch (e) {
      console.error('加载章节列表失败', e);
    }
  }, []);

  const evaluateCoverage = useCallback(
    async (
      projectId: string,
      nodes?: OutlineNode[],
      autoSave: boolean = false,
      silentNoMatrix: boolean = true,
    ): Promise<Record<string, unknown> | null> => {
      if (!projectId) return null;
      const reqSeq = ++coverageSeqRef.current;
      setCoverageStatus('loading');
      setCoverageInfoMsg('');
      try {
        const res = await generateApi.evaluateScoreCoverage(
          projectId,
          nodes && nodes.length > 0 ? nodes : undefined,
          autoSave,
        );
        if (reqSeq !== coverageSeqRef.current) return null;
        if (res.data && typeof res.data === 'object' && (res.data as { success?: boolean }).success === false) {
          const msg = String((res.data as { error?: unknown }).error || '覆盖率诊断失败');
          if (msg.includes('评分矩阵') || msg.includes('评分细则') || msg.includes('招标解读')) {
            setScoreCoverage(null);
            setCoverageStatus('no_matrix');
            setCoverageInfoMsg(msg);
          } else {
            setCoverageStatus('error');
            setCoverageInfoMsg(msg);
          }
          return null;
        }
        const payload =
          res.data && typeof res.data === 'object' && 'data' in res.data
            ? (res.data as { data: Record<string, unknown> }).data
            : (res.data as Record<string, unknown>);
        setScoreCoverage(payload ?? null);
        setCoverageStatus('ready');
        return payload ?? null;
      } catch (e: unknown) {
        if (reqSeq !== coverageSeqRef.current) return null;
        const msg = getApiErrorMessage(e, '覆盖率诊断失败');
        const isMissingMatrix =
          msg.includes('评分矩阵') ||
          msg.includes('评分细则') ||
          msg.includes('招标解读') ||
          msg.includes('400');
        if (isMissingMatrix && silentNoMatrix) {
          setScoreCoverage(null);
          setCoverageStatus('no_matrix');
          setCoverageInfoMsg(
            '当前项目尚未在「Step 1 招标解读」中提取到评分细则，完成解读后将自动对照大纲诊断评分覆盖率。',
          );
        } else {
          setCoverageStatus('error');
          setCoverageInfoMsg(msg);
        }
        return null;
      }
    },
    [],
  );

  const processOutlineResult = useCallback(
    (projectId: string, data: Record<string, unknown> | null, triggerCoverage: boolean = true) => {
      setOutlineResult(data);
      let payload = data;
      if (
        payload &&
        !payload.outline &&
        payload.data &&
        typeof payload.data === 'object' &&
        !Array.isArray(payload.data)
      ) {
        payload = payload.data as Record<string, unknown>;
      }
      const outline = payload?.outline || payload;
      const resultMode = (payload?.mode as string) || outlineMode;

      let scoringItems: Array<{ category: string; item: string; score: unknown }> = [];
      let matchedCount = 0;
      if (outline && typeof outline === 'object' && !Array.isArray(outline)) {
        const outlineObj = outline as Record<string, unknown>;
        const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
        if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
          scoringItems = Object.entries(scoreMapping).map(([name, chapterId]) => ({
            category: '',
            item: name,
            score: `→ 章节 ${chapterId}`,
          }));
          matchedCount = Object.keys(scoreMapping).length;
        }
      }

      setOutlineBasis({
        mode: resultMode,
        scoringItems,
        matchedCount,
        totalItems: scoringItems.length,
      });

      let parsedNodes: OutlineNode[] = [];
      if (Array.isArray(outline)) {
        parsedNodes = normalizeOutlineNodes(outline as OutlineNode[], 'ol');
      } else if (outline && typeof outline === 'object') {
        const outlineObj = outline as Record<string, unknown>;
        const rawNodes = (outlineObj.chapters || outlineObj.sections || []) as OutlineNode[];
        const scoreMapping = outlineObj.score_mapping as Record<string, string> | undefined;
        if (scoreMapping && typeof scoreMapping === 'object' && !Array.isArray(scoreMapping)) {
          const nodeScoreMap: Record<string, string[]> = {};
          for (const [scoreKey, chapterId] of Object.entries(scoreMapping)) {
            const cid = String(chapterId);
            if (!nodeScoreMap[cid]) nodeScoreMap[cid] = [];
            nodeScoreMap[cid].push(scoreKey);
          }
          const assignScoreMapping = (nodeList: OutlineNode[]): OutlineNode[] =>
            nodeList.map((node) => ({
              ...node,
              score_mapping: nodeScoreMap[node.id] || node.score_mapping || undefined,
              children: node.children ? assignScoreMapping(node.children) : [],
            }));
          parsedNodes = normalizeOutlineNodes(assignScoreMapping(rawNodes), 'ol');
        } else {
          parsedNodes = normalizeOutlineNodes(rawNodes, 'ol');
        }
      }

      setOutlineNodes(parsedNodes);
      setOutlineDirty(false);
      void loadChapters(projectId);
      if (triggerCoverage) {
        void evaluateCoverage(projectId, parsedNodes, false, true);
      }
      setLoading(false);
    },
    [outlineMode, loadChapters, evaluateCoverage],
  );

  const loadOutline = useCallback(
    async (projectId: string) => {
      if (!projectId) return;
      try {
        const res = await generateApi.getOutline(projectId);
        if (res.data?.has_outline && res.data.outline) {
          if (res.data.mode) setOutlineMode(res.data.mode);
          processOutlineResult(
            projectId,
            { outline: res.data.outline, mode: res.data.mode || 'aligned' },
            true,
          );
        } else {
          // 尚无大纲时也静默探测是否有评分细则，便于用户直接查看待覆盖得分点或友好提示
          void evaluateCoverage(projectId, [], false, true);
        }
      } catch (e) {
        console.error('加载已保存大纲失败', e);
      }
    },
    [processOutlineResult, evaluateCoverage],
  );

  // 切换项目时重置全部页面状态并重新加载
  useEffect(() => {
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    isStreamingRef.current = false;
    batchAbortRef.current = true;
    setIsStreaming(false);
    setBatchRunning(false);
    setBatchProgress(null);

    setError('');
    setOutlineNodes([]);
    setOutlineResult(null);
    setOutlineBasis(null);
    setOutlineDirty(false);
    setOutlineSaveMsg(null);
    setScoreCoverage(null);
    setCoverageStatus('idle');
    setCoverageInfoMsg('');
    setCoverageFeedbackMsg('');
    setChapters([]);
    setSelectedChapterId('');
    setStreamContent('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setRevisionInstruction('');
    setChapterSaveMsg(null);
    setGates([]);

    if (selectedProjectId) {
      void loadGates(selectedProjectId);
      void loadChapters(selectedProjectId);
      void loadOutline(selectedProjectId);
    }
  }, [selectedProjectId, loadGates, loadChapters, loadOutline]);

  // 选中章节即自动加载正文、补充说明及关联招标要点（彻底取消手动「查看已生成」按钮）
  useEffect(() => {
    if (!selectedProjectId || !selectedChapterId) {
      setStreamContent('');
      setChapterSupplement('');
      setChapterHints(null);
      setChapterHasIllustration(false);
      setContentDirty(false);
      setSupplementDirty(false);
      setChapterLoading(false);
      return;
    }
    if (isStreamingRef.current) {
      return;
    }

    const reqSeq = ++chapterLoadSeqRef.current;
    // 立即清空上一章内容，防止串章显示
    setStreamContent('');
    setChapterSupplement('');
    setChapterHints(null);
    setChapterHasIllustration(false);
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setChapterSaveMsg(null);
    setHintsExpanded(false);
    setChapterLoading(true);

    generateApi
      .getChapterContent(selectedProjectId, selectedChapterId)
      .then((res) => {
        if (reqSeq !== chapterLoadSeqRef.current || isStreamingRef.current) return;
        const ch = res.data?.chapter;
        setStreamContent(ch?.content || '');
        setChapterSupplement(ch?.supplement || '');
        setChapterHints(ch?.chapter_hints || null);
        setChapterHasIllustration(Boolean(ch?.has_illustration));
        setContentDirty(false);
        setSupplementDirty(false);
      })
      .catch((e: unknown) => {
        if (reqSeq !== chapterLoadSeqRef.current) return;
        setError(getApiErrorMessage(e, '加载章节内容失败'));
      })
      .finally(() => {
        if (reqSeq === chapterLoadSeqRef.current) {
          setChapterLoading(false);
        }
      });
  }, [selectedProjectId, selectedChapterId]);

  const handleGenerateOutline = async () => {
    if (!selectedProjectId) return;
    try {
      const outlineRes = await generateApi.getOutline(selectedProjectId);
      if (outlineRes.data?.has_outline) {
        const chapRes = await generateApi.listChapters(selectedProjectId);
        const genCount = (chapRes.data?.chapters || []).filter(
          (c) => c.status === 'generated' && (c.word_count || 0) > 0,
        ).length;
        setPendingStructureType(null);
        setOverwriteMsg(
          genCount > 0
            ? `当前项目已有一版大纲，其中 ${genCount} 个章节已生成正文。\n重新生成将覆盖现有大纲；标题发生变化的章节，其已生成的正文会被清除。\n\n确定要重新生成吗？`
            : '当前项目已有一版大纲，重新生成将覆盖它（不保留旧版）。\n\n确定要继续吗？',
        );
        setShowOverwriteConfirm(true);
        return;
      }
    } catch {
      // 状态检查失败时不阻断生成流程
    }
    await doGenerateOutline();
  };

  const doGenerateOutline = async () => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    setLoading(true);
    setError('');
    setOutlineBasis(null);
    setGeneratingProgress('提交生成任务...');

    try {
      const submitRes = await generateApi.generateOutline(projectId, outlineMode);
      const taskId = submitRes.data?.task_id;
      if (!taskId) {
        processOutlineResult(projectId, submitRes.data, true);
        return;
      }

      setGeneratingProgress('大纲生成中，请耐心等待（约 1-3 分钟）...');
      const maxPolls = 120;
      const pollInterval = 5000;

      for (let i = 0; i < maxPolls; i++) {
        await new Promise((r) => setTimeout(r, pollInterval));
        try {
          const statusRes = await generateApi.getTaskStatus(taskId);
          const task = statusRes.data;

          if (task.status === 'completed') {
            setGeneratingProgress('');
            const result = task.result;
            if (result && result.success === false) {
              setError(result.error || '大纲生成结果为空，请重试');
              setLoading(false);
              return;
            }
            processOutlineResult(projectId, result, true);
            return;
          } else if (task.status === 'failed' || task.status === 'cancelled') {
            setGeneratingProgress('');
            setError(task.error || (task.status === 'cancelled' ? '大纲生成已取消' : '大纲生成失败'));
            setLoading(false);
            return;
          } else {
            const elapsed = task.elapsed_seconds ? `${Math.round(task.elapsed_seconds)}s` : '';
            setGeneratingProgress(`大纲生成中... ${elapsed}`);
          }
        } catch {
          // 轮询瞬时失败继续重试
        }
      }

      setGeneratingProgress('');
      setError('大纲生成超时，请重试');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '大纲生成失败'));
    } finally {
      setLoading(false);
    }
  };

  // 将标准目录库接口返回的 flatSections 转换为树形 OutlineNode[]
  const parseStructureSectionsToNodes = (
    flatSections: Array<Record<string, unknown>>,
    structureType: string,
  ): OutlineNode[] => {
    const roots: OutlineNode[] = [];
    let lastLevel1: OutlineNode | null = null;
    const ts = Date.now();
    flatSections.forEach((s, idx) => {
      const node: OutlineNode = {
        id: `tpl_${structureType}_${ts}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        title: String(s.title ?? '').trim() || `标准章节 ${idx + 1}`,
        level: Number(s.level ?? 1),
        children: [],
        status: 'pending',
        page_target: typeof s.page_target === 'number' ? s.page_target : undefined,
      };
      if (node.level <= 1 || !lastLevel1) {
        node.level = 1;
        roots.push(node);
        lastLevel1 = node;
      } else {
        lastLevel1.children.push(node);
      }
    });
    return roots;
  };

  const handleApplyStructureTemplate = async (structureType: string, mode: 'append' | 'replace') => {
    if (!selectedProjectId) return;
    if (mode === 'replace' && outlineNodes.length > 0) {
      const tplLabel = STRUCTURE_TEMPLATES.find((t) => t.key === structureType)?.label || structureType;
      setPendingStructureType(structureType);
      setOverwriteMsg(
        `替换当前大纲将使用「${tplLabel}」标准分册目录完全覆盖现有大纲（当前有 ${outlineNodes.length} 个一级章节）。\n如需保留现有章节，请改用「+ 追加到大纲」。\n\n确定要替换当前大纲吗？`,
      );
      setShowOverwriteConfirm(true);
      return;
    }
    await doApplyStructureTemplate(structureType, mode);
  };

  const doApplyStructureTemplate = async (structureType: string, mode: 'append' | 'replace') => {
    if (!selectedProjectId) return;
    const projectId = selectedProjectId;
    const tplLabel = STRUCTURE_TEMPLATES.find((t) => t.key === structureType)?.label || structureType;
    setStructureLoadingKey(`${structureType}:${mode}`);
    setError('');
    try {
      const res = await generateApi.generateStructure(projectId, structureType);
      const payload = res.data?.data as Record<string, unknown> | undefined;
      const structures = payload?.structures as
        | Record<string, { sections?: Array<Record<string, unknown>> }>
        | undefined;
      const flatSections = structures?.[structureType]?.sections;
      if (!Array.isArray(flatSections) || flatSections.length === 0) {
        setError(`「${tplLabel}」目录骨架返回为空，请稍后重试`);
        return;
      }

      const templateRoots = parseStructureSectionsToNodes(flatSections, structureType);
      let nextNodes: OutlineNode[];
      let addedCount = templateRoots.length;

      if (mode === 'append' && outlineNodes.length > 0) {
        const existingTitles = collectOutlineTitles(outlineNodes);
        const nonDupRoots = templateRoots.filter(
          (node) => !existingTitles.has(node.title.trim().toLowerCase()),
        );
        addedCount = nonDupRoots.length;
        if (addedCount === 0) {
          setOutlineSaveMsg({
            type: 'success',
            text: `「${tplLabel}」目录中的章节均已在大纲中，无需重复追加`,
          });
          setTimeout(() => setOutlineSaveMsg(null), 4000);
          return;
        }
        nextNodes = [...outlineNodes, ...nonDupRoots];
      } else {
        nextNodes = templateRoots;
      }

      setOutlineNodes(nextNodes);
      await generateApi.saveOutline(projectId, nextNodes);
      setOutlineDirty(false);
      await loadChapters(projectId);
      await evaluateCoverage(projectId, nextNodes, false, true);

      setOutlineSaveMsg({
        type: 'success',
        text:
          mode === 'append'
            ? `已从「${tplLabel}」目录库追加 ${addedCount} 个章节并自动保存，评分覆盖率已刷新`
            : `已使用「${tplLabel}」目录骨架替换大纲并自动保存（共 ${nextNodes.length} 章）`,
      });
      setTimeout(() => setOutlineSaveMsg(null), 4500);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '应用标准目录模板失败'));
    } finally {
      setStructureLoadingKey(null);
    }
  };

  // 从评分覆盖表补齐单个缺失章节 -> 立即保存大纲 + 同步章节 + 实时重算覆盖率
  const handleAddCoverageSection = async (title: string, scoreItem: string) => {
    if (!selectedProjectId) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const existing = collectOutlineTitles(outlineNodes);
    if (existing.has(cleanTitle.toLowerCase())) {
      setCoverageFeedbackMsg(`大纲中已存在「${cleanTitle}」，无需重复添加。`);
      return;
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const newNode: OutlineNode = {
      id: `cov_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: cleanTitle,
      level: 1,
      children: [],
      score_mapping: scoreItem ? [scoreItem] : undefined,
      status: 'pending',
    };
    const updatedNodes = [...outlineNodes, newNode];
    setOutlineNodes(updatedNodes);
    setCoverageSyncing(true);
    setError('');
    try {
      const nextPayload = await evaluateCoverage(selectedProjectId, updatedNodes, true, false);
      setOutlineDirty(false);
      await loadChapters(selectedProjectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率已提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(`已补齐章节「${cleanTitle}」并自动保存同步大纲${rateDelta}`);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '补齐章节并更新覆盖率失败'));
    } finally {
      setCoverageSyncing(false);
    }
  };

  // 一键补齐全部缺失章节 -> 立即保存大纲 + 同步章节 + 实时重算覆盖率
  const handleAddAllUncoveredSections = async (items: Array<{ title: string; scoreItem: string }>) => {
    if (!selectedProjectId || items.length === 0) return;
    const existing = collectOutlineTitles(outlineNodes);
    const toAdd: OutlineNode[] = [];
    const baseTs = Date.now();
    items.forEach((item, idx) => {
      const cleanTitle = item.title.trim();
      const key = cleanTitle.toLowerCase();
      if (!cleanTitle || existing.has(key)) return;
      existing.add(key);
      toAdd.push({
        id: `cov_${baseTs}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
        title: cleanTitle,
        level: 1,
        children: [],
        score_mapping: item.scoreItem ? [item.scoreItem] : undefined,
        status: 'pending',
      });
    });

    if (toAdd.length === 0) {
      setCoverageFeedbackMsg('所有缺失评分项均已在大纲中。');
      return;
    }

    const prevRate = parseCoverageRate(scoreCoverage);
    const updatedNodes = [...outlineNodes, ...toAdd];
    setOutlineNodes(updatedNodes);
    setCoverageSyncing(true);
    setError('');
    try {
      const nextPayload = await evaluateCoverage(selectedProjectId, updatedNodes, true, false);
      setOutlineDirty(false);
      await loadChapters(selectedProjectId);
      const nextRate = parseCoverageRate(nextPayload);
      const rateDelta =
        prevRate !== null && nextRate !== null && prevRate !== nextRate
          ? `，覆盖率实时提升：${prevRate}% → ${nextRate}%`
          : nextRate !== null
          ? `，当前覆盖率 ${nextRate}%`
          : '';
      setCoverageFeedbackMsg(`已一键补齐 ${toAdd.length} 个缺失章节并自动保存大纲${rateDelta}`);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '批量补齐缺失章节失败'));
    } finally {
      setCoverageSyncing(false);
    }
  };

  const handleSaveOutline = async () => {
    if (!selectedProjectId || outlineNodes.length === 0) return;
    setOutlineSaving(true);
    setError('');
    try {
      await generateApi.saveOutline(selectedProjectId, outlineNodes);
      setOutlineDirty(false);
      setOutlineSaveMsg({ type: 'success', text: '大纲已保存，章节列表与评分覆盖诊断已同步' });
      await loadChapters(selectedProjectId);
      await evaluateCoverage(selectedProjectId, outlineNodes, false, true);
    } catch (e: unknown) {
      setOutlineSaveMsg({ type: 'error', text: getApiErrorMessage(e, '大纲保存失败') });
    } finally {
      setOutlineSaving(false);
      setTimeout(() => setOutlineSaveMsg(null), 4000);
    }
  };

  // Outline tree mutation helpers
  const updateNodeTitle = (nodes: OutlineNode[], nodeId: string, newTitle: string): OutlineNode[] =>
    nodes.map((node) => {
      if (node.id === nodeId) return { ...node, title: newTitle };
      if (node.children) return { ...node, children: updateNodeTitle(node.children, nodeId, newTitle) };
      return node;
    });

  const removeNode = (nodes: OutlineNode[], nodeId: string): OutlineNode[] =>
    nodes
      .filter((node) => node.id !== nodeId)
      .map((node) => ({
        ...node,
        children: node.children ? removeNode(node.children, nodeId) : [],
      }));

  const addChildNode = (nodes: OutlineNode[], parentId: string, child: OutlineNode): OutlineNode[] =>
    nodes.map((node) => {
      if (node.id === parentId) return { ...node, children: [...(node.children || []), child] };
      if (node.children) return { ...node, children: addChildNode(node.children, parentId, child) };
      return node;
    });

  const handleSaveEdit = (nodeId: string) => {
    const cleaned = editText.trim();
    if (cleaned) {
      setOutlineNodes((prev) => updateNodeTitle(prev, nodeId, cleaned));
      setOutlineDirty(true);
    }
    setEditingNode(null);
    setEditText('');
  };

  const handleCancelEdit = () => {
    setEditingNode(null);
    setEditText('');
  };

  // Manual save of chapter supplement
  const handleSaveSupplement = async () => {
    if (!selectedProjectId || !selectedChapterId) return;
    setSupplementSaving(true);
    setError('');
    try {
      await generateApi.saveChapterContent(selectedProjectId, selectedChapterId, {
        supplement: chapterSupplement,
      });
      setSupplementDirty(false);
      setChapterSaveMsg({ type: 'success', text: '本章补充说明已保存，AI 生成或重写时将自动融合' });
      await loadChapters(selectedProjectId);
      setTimeout(() => setChapterSaveMsg(null), 3500);
    } catch (e: unknown) {
      setChapterSaveMsg({ type: 'error', text: getApiErrorMessage(e, '保存补充说明失败') });
    } finally {
      setSupplementSaving(false);
    }
  };

  // Manual save of chapter content (and supplement together)
  const handleSaveChapterContent = async () => {
    if (!selectedProjectId || !selectedChapterId) return;
    setChapterSaving(true);
    setError('');
    try {
      await generateApi.saveChapterContent(selectedProjectId, selectedChapterId, {
        content: streamContent,
        supplement: chapterSupplement,
      });
      setContentDirty(false);
      setSupplementDirty(false);
      setChapterSaveMsg({
        type: 'success',
        text: `正文修改已保存（共 ${streamContent.trim().length} 字）`,
      });
      await loadChapters(selectedProjectId);
      setTimeout(() => setChapterSaveMsg(null), 3500);
    } catch (e: unknown) {
      setChapterSaveMsg({ type: 'error', text: getApiErrorMessage(e, '保存正文失败') });
    } finally {
      setChapterSaving(false);
    }
  };

  // Core POST SSE streaming helper
  const runStreamOnce = useCallback(
    async (
      chapterId: string,
      options: {
        mode: string;
        supplement?: string;
        revisionInstruction?: string;
        useExistingContent?: boolean;
      },
    ): Promise<boolean> => {
      if (!selectedProjectId) return false;
      const projectId = selectedProjectId;

      streamAbortRef.current?.abort();
      const controller = new AbortController();
      streamAbortRef.current = controller;

      isStreamingRef.current = true;
      setIsStreaming(true);
      setStreamContent('');
      setContentDirty(false);
      setManualEditMode(false);
      setChapterSaveMsg(null);
      setError('');

      let succeeded = false;
      let streamError = '';

      await generateApi.streamChapterPost(
        projectId,
        chapterId,
        {
          mode: options.mode,
          ...(options.supplement !== undefined ? { supplement: options.supplement } : {}),
          ...(options.revisionInstruction ? { revision_instruction: options.revisionInstruction } : {}),
          use_existing_content: Boolean(options.useExistingContent),
          enable_illustration: enableIllustration,
          ...(enableIllustration
            ? {
                illustration_provider: aiImageProvider || 'default',
                illustration_size: aiImageSize,
                remove_watermark: removeWatermark,
                ...(aiImagePrompt.trim() ? { illustration_prompt: aiImagePrompt.trim() } : {}),
              }
            : {}),
        },
        {
          onChunk: (chunk) => {
            setStreamContent((prev) => prev + chunk);
          },
          onDone: (meta) => {
            succeeded = true;
            if (meta.illustration_saved) {
              setChapterHasIllustration(true);
            }
          },
          onError: (err) => {
            streamError = err;
          },
        },
        controller.signal,
      );

      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
      }
      isStreamingRef.current = false;
      setIsStreaming(false);

      if (controller.signal.aborted) {
        // 断线/停止后后端若保留了半途草稿，同步刷新章节列表
        void loadChapters(projectId);
        return false;
      }

      if (streamError) {
        setError(`生成失败：${streamError}`);
        void loadChapters(projectId);
        return false;
      }

      if (succeeded) {
        if (options.supplement !== undefined) {
          setSupplementDirty(false);
        }
        setContentDirty(false);
        await loadChapters(projectId);
        return true;
      }

      return false;
    },
    [
      selectedProjectId,
      enableIllustration,
      aiImageProvider,
      aiImageSize,
      removeWatermark,
      aiImagePrompt,
      loadChapters,
    ],
  );

  const handleStreamGenerate = async (
    chapterId: string,
    opts?: { revisionInstruction?: string; useExistingContent?: boolean },
  ) => {
    if (!selectedProjectId || isStreaming || batchRunning || !chapterId) return;
    const ok = await runStreamOnce(chapterId, {
      mode: genMode,
      supplement: chapterSupplement,
      revisionInstruction: opts?.revisionInstruction,
      useExistingContent: opts?.useExistingContent,
    });
    if (ok) {
      setChapterSaveMsg({
        type: 'success',
        text: opts?.revisionInstruction
          ? '已按修改建议重新生成本章正文并自动保存'
          : '本章正文已生成完成并自动保存',
      });
      setTimeout(() => setChapterSaveMsg(null), 4000);
    }
  };

  const handleStopStream = () => {
    batchAbortRef.current = true;
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    isStreamingRef.current = false;
    setIsStreaming(false);
  };

  // 一键顺序生成全部未完成章节（走 streamChapterPost，不传当前章临时 supplement，后端自动读取各章已存补充说明）
  const handleBatchGenerate = async () => {
    if (!selectedProjectId || isStreaming || batchRunning) return;
    const projectId = selectedProjectId;
    const pending = chapters.filter((c) => c.status !== 'generated');
    if (pending.length === 0) {
      setError('没有待生成的章节（已生成章节不会重跑；如需重新生成请单独点击该章节操作）');
      return;
    }

    // 若当前章节有未保存的补充说明，先自动落库以免批量生成时遗漏
    if (supplementDirty && selectedChapterId) {
      try {
        await generateApi.saveChapterContent(projectId, selectedChapterId, {
          supplement: chapterSupplement,
        });
        setSupplementDirty(false);
      } catch {
        // 忽略自动保存错误，不阻断批量任务
      }
    }

    setError('');
    batchAbortRef.current = false;
    setBatchRunning(true);
    const failed: string[] = [];

    try {
      for (let i = 0; i < pending.length; i++) {
        if (batchAbortRef.current) break;
        const ch = pending[i];
        setBatchProgress({ index: i + 1, total: pending.length, title: ch.title });
        // 先置 isStreamingRef 为 true，切换选中章节时不会触发回载覆盖流式输出
        isStreamingRef.current = true;
        setSelectedChapterId(ch.id);

        const ok = await runStreamOnce(ch.id, {
          mode: genMode,
          useExistingContent: false,
        });
        if (!ok && batchAbortRef.current) break;
        if (!ok) failed.push(ch.title);
        if (!batchAbortRef.current && i < pending.length - 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    } finally {
      setBatchRunning(false);
      setBatchProgress(null);
      await loadChapters(projectId);
    }

    if (batchAbortRef.current) {
      setError('批量生成已停止。再次点击「一键生成未完成章节」会自动跳过已完成章节继续生成。');
    } else if (failed.length > 0) {
      setError(`批量生成完成，以下 ${failed.length} 章失败，可点击左侧章节单独重试：${failed.join('、')}`);
    } else {
      setChapterSaveMsg({ type: 'success', text: `全部 ${pending.length} 个待生成章节已完成！` });
      setTimeout(() => setChapterSaveMsg(null), 5000);
    }
  };

  const handleAppendRevisionChip = (chip: string) => {
    setRevisionInstruction((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return chip;
      if (trimmed.includes(chip)) return trimmed;
      return `${trimmed}；${chip}`;
    });
  };

  const handleCopyContent = async () => {
    if (!streamContent) return;
    try {
      await navigator.clipboard.writeText(streamContent);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = streamContent;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setContentCopied(true);
      setTimeout(() => setContentCopied(false), 2000);
    }
  };

  const handleConfirmGate = async (stage: string) => {
    if (!selectedProjectId) return;
    try {
      await projectApi.confirmGate(selectedProjectId, stage);
      await loadGates(selectedProjectId);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '闸门确认失败'));
    }
  };

  const countOutlineNodes = (nodes: OutlineNode[]): number =>
    nodes.reduce((acc, n) => acc + 1 + countOutlineNodes(n.children || []), 0);

  const getGatePreview = (
    stage: string,
  ): { text: string; jumpTo?: 'outline' | 'generate'; jumpLabel?: string } | null => {
    if (stage === 'interpret_review') {
      return { text: '审核对象：招标文件解读结果（关键信息、评分办法、实质性要求），请在「招标解读」页核对' };
    }
    if (stage === 'outline_review') {
      if (outlineNodes.length === 0) {
        return { text: '尚未生成大纲 —— 请先在「① 大纲编排与评分覆盖」页生成或导入大纲' };
      }
      const total = countOutlineNodes(outlineNodes);
      const titles = outlineNodes
        .slice(0, 4)
        .map((n) => n.title)
        .filter(Boolean)
        .join(' / ');
      return {
        text: `当前大纲：${outlineNodes.length} 个一级章节、共 ${total} 个节点（${titles}${outlineNodes.length > 4 ? ' …' : ''}）`,
        jumpTo: 'outline',
        jumpLabel: '去查看大纲',
      };
    }
    if (stage === 'content_review') {
      if (chapters.length === 0) {
        return { text: '尚无章节 —— 大纲落库后即可逐章生成正文' };
      }
      return {
        text: `正文进度：${completedChaptersCount}/${chapters.length} 章已生成，合计约 ${totalGeneratedWords} 字`,
        jumpTo: 'generate',
        jumpLabel: '去查看正文',
      };
    }
    if (stage === 'check_review') {
      return {
        text:
          liveCoverageRate !== null
            ? `审核对象：评分覆盖率 ${liveCoverageRate}%（可在「① 大纲编排与评分覆盖」与独立工具「标书合规审查」中核验）`
            : '审核对象：合规性与质量检查报告，建议完成覆盖诊断与合规审查',
      };
    }
    if (stage === 'format_review') {
      return { text: '审核对象：排版后的 Word 文档（目录、页码、样式是否符合招标要求）' };
    }
    if (stage === 'final_review') {
      return { text: '审核对象：最终完整标书，确认无误后在「Step 3 标书导出」下载提交' };
    }
    return null;
  };

  const handleGenerateAiImage = async () => {
    if (!aiImagePrompt.trim()) return;
    setAiImageLoading(true);
    setAiImageResult('');
    setError('');
    try {
      const res = await aiImageApi.generate({
        prompt: aiImagePrompt.trim(),
        provider: aiImageProvider || 'default',
        provider_id: aiImageProvider || '',
        image_size: aiImageSize,
        remove_watermark: removeWatermark,
      });
      const body = res.data as {
        success?: boolean;
        data?: { image_url?: string; url?: string; base64?: string };
        error?: string;
      };
      if (body.success === false) {
        throw new Error(body.error || 'AI配图生成失败');
      }
      const inner = body.data || {};
      const imageUrl =
        inner.image_url ||
        inner.url ||
        (inner.base64
          ? inner.base64.startsWith('data:')
            ? inner.base64
            : `data:image/png;base64,${inner.base64}`
          : '');
      setAiImageResult(imageUrl);
      if (imageUrl) {
        setAiImageHistory((prev) =>
          [{ prompt: aiImagePrompt, url: imageUrl, timestamp: Date.now() }, ...prev].slice(0, 5),
        );
        if (selectedProjectId && selectedChapterId) {
          generateApi
            .saveChapterIllustration(selectedProjectId, selectedChapterId, {
              image_url: inner.image_url || inner.url,
              base64: inner.base64,
            })
            .then(() => setChapterHasIllustration(true))
            .catch(() => {
              /* 落盘失败不阻断前端预览 */
            });
        }
      }
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, 'AI配图生成失败'));
    } finally {
      setAiImageLoading(false);
    }
  };

  const renderOutlineNode = (node: OutlineNode, depth: number = 0) => {
    const isEditing = editingNode === node.id;
    const indent = depth * 22;

    // 合并节点自带 score_mapping 与实时覆盖诊断返回的对应评分项名称
    const coverageMatched = sectionScoreMap.get(node.title.trim().toLowerCase()) || [];
    const mergedScores = Array.from(new Set([...(node.score_mapping || []), ...coverageMatched]));

    return (
      <div key={node.id}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '7px 10px',
            marginLeft: `${indent}px`,
            borderRadius: '6px',
            background: isEditing ? '#eff6ff' : 'transparent',
            border: '1px solid transparent',
            fontSize: '13px',
          }}
          onMouseEnter={(e) => {
            if (!isEditing) (e.currentTarget as HTMLDivElement).style.background = '#f8fafc';
          }}
          onMouseLeave={(e) => {
            if (!isEditing) (e.currentTarget as HTMLDivElement).style.background = 'transparent';
          }}
        >
          <GripVertical size={14} color="#94a3b8" style={{ flexShrink: 0 }} />

          {node.children && node.children.length > 0 ? (
            <ChevronDown size={14} color="#64748b" style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={14} color="#cbd5e1" style={{ flexShrink: 0 }} />
          )}

          {isEditing ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flex: 1 }}>
              <input
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveEdit(node.id);
                  if (e.key === 'Escape') handleCancelEdit();
                }}
                style={{
                  flex: 1,
                  padding: '4px 8px',
                  border: '1px solid var(--color-primary)',
                  borderRadius: '4px',
                  fontSize: '13px',
                  outline: 'none',
                }}
                autoFocus
              />
              <button
                type="button"
                onClick={() => handleSaveEdit(node.id)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px' }}
                title="确认修改"
              >
                <Check size={14} color="#059669" />
              </button>
              <button
                type="button"
                onClick={handleCancelEdit}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px' }}
                title="取消"
              >
                <X size={14} color="#dc2626" />
              </button>
            </div>
          ) : (
            <>
              <span style={{ flex: 1, fontWeight: depth < 2 ? 600 : 400, color: 'var(--color-text)' }}>
                {node.title}
              </span>
              {mergedScores.length > 0 && (
                <span
                  title={`关联评分项：${mergedScores.join('、')}`}
                  style={{
                    fontSize: '11px',
                    color: '#047857',
                    background: '#ecfdf5',
                    border: '1px solid #a7f3d0',
                    padding: '2px 8px',
                    borderRadius: '999px',
                    maxWidth: '280px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontWeight: 500,
                  }}
                >
                  🎯 关联评分：{mergedScores[0]}
                  {mergedScores.length > 1 ? ` 等${mergedScores.length}项` : ''}
                </span>
              )}
              {node.page_target && (
                <span
                  style={{
                    fontSize: '11px',
                    color: '#475569',
                    background: '#f1f5f9',
                    padding: '2px 6px',
                    borderRadius: '4px',
                    flexShrink: 0,
                  }}
                >
                  ~{node.page_target}页
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  setEditingNode(node.id);
                  setEditText(node.title);
                }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px', opacity: 0.6 }}
                title="重命名章节"
              >
                <Edit3 size={12} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setOutlineNodes((prev) => removeNode(prev, node.id));
                  setOutlineDirty(true);
                }}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '2px',
                  opacity: 0.6,
                  color: '#dc2626',
                }}
                title="删除章节"
              >
                <Trash2 size={12} />
              </button>
              <button
                type="button"
                onClick={() => {
                  const childId = `new_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
                  const child: OutlineNode = {
                    id: childId,
                    title: '新子章节',
                    level: node.level + 1,
                    children: [],
                    status: 'pending',
                  };
                  setOutlineNodes((prev) => addChildNode(prev, node.id, child));
                  setOutlineDirty(true);
                  setEditingNode(childId);
                  setEditText('新子章节');
                }}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '2px',
                  opacity: 0.6,
                  color: '#059669',
                }}
                title="添加子章节"
              >
                <Plus size={12} />
              </button>
            </>
          )}
        </div>
        {node.children && node.children.map((child) => renderOutlineNode(child, depth + 1))}
      </div>
    );
  };

  const scoringHintsCount = chapterHints?.scoring_points?.length || 0;
  const mandatoryHintsCount = chapterHints?.mandatory_params?.length || 0;
  const hasChapterHints = scoringHintsCount > 0 || mandatoryHintsCount > 0;
  const pendingChaptersCount = chapters.filter((c) => c.status !== 'generated').length;
  const confirmedGatesCount = gates.filter((g) => g.status === 'confirmed').length;

  return (
    <div className="page-fade-in">
      <StepHeader
        step={2}
        title="投标生成"
        subtitle="① 拟定标书大纲与评分覆盖诊断 → ② 逐章生成、手动补充与按建议重写正文"
        color="#059669"
        nextPath="/export"
        nextLabel="下一步：标书导出"
      />

      {!selectedProjectId && (
        <div
          style={{
            background: '#fffbeb',
            borderRadius: '10px',
            padding: '12px 16px',
            border: '1px solid #fde68a',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontSize: '13px',
            color: '#92400e',
          }}
        >
          <AlertTriangle size={16} color="#d97706" style={{ flexShrink: 0 }} />
          <span>请先在最上方导航栏的「项目」下拉框中选择或新建一个投标项目，再编排标书大纲或生成章节正文。</span>
        </div>
      )}

      {/* 两阶段清晰工作台切换栏 + 右侧次要「阶段闸门确认」胶囊 */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '12px',
          marginBottom: '18px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => setActiveSection('outline')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '10px 16px',
              background: activeSection === 'outline' ? '#059669' : 'var(--color-surface)',
              color: activeSection === 'outline' ? 'white' : 'var(--color-text)',
              border: `1px solid ${activeSection === 'outline' ? '#059669' : 'var(--color-border)'}`,
              borderRadius: '10px',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 600,
              boxShadow: activeSection === 'outline' ? '0 2px 8px rgba(5, 150, 105, 0.25)' : 'none',
            }}
          >
            <ListTree size={16} />
            <span>① 大纲编排与评分覆盖</span>
            {liveCoverageRate !== null && (
              <span
                style={{
                  fontSize: '11px',
                  padding: '1px 7px',
                  borderRadius: '999px',
                  background:
                    activeSection === 'outline'
                      ? 'rgba(255,255,255,0.2)'
                      : liveCoverageRate >= 90
                      ? '#ecfdf5'
                      : '#fffbeb',
                  color:
                    activeSection === 'outline'
                      ? 'white'
                      : liveCoverageRate >= 90
                      ? '#059669'
                      : '#d97706',
                }}
              >
                覆盖 {liveCoverageRate}%
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveSection('generate')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '10px 16px',
              background: activeSection === 'generate' ? '#059669' : 'var(--color-surface)',
              color: activeSection === 'generate' ? 'white' : 'var(--color-text)',
              border: `1px solid ${activeSection === 'generate' ? '#059669' : 'var(--color-border)'}`,
              borderRadius: '10px',
              cursor: 'pointer',
              fontSize: '13px',
              fontWeight: 600,
              boxShadow: activeSection === 'generate' ? '0 2px 8px rgba(5, 150, 105, 0.25)' : 'none',
            }}
          >
            <PenTool size={16} />
            <span>② 章节正文生成与精修</span>
            {chapters.length > 0 && (
              <span
                style={{
                  fontSize: '11px',
                  padding: '1px 7px',
                  borderRadius: '999px',
                  background: activeSection === 'generate' ? 'rgba(255,255,255,0.2)' : '#f1f5f9',
                  color: activeSection === 'generate' ? 'white' : '#475569',
                }}
              >
                {completedChaptersCount}/{chapters.length} 章
              </span>
            )}
          </button>
        </div>

        <button
          type="button"
          onClick={() => setActiveSection('gate')}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '7px 12px',
            borderRadius: '999px',
            fontSize: '12px',
            fontWeight: 500,
            cursor: 'pointer',
            background: activeSection === 'gate' ? '#334155' : 'var(--color-surface)',
            color: activeSection === 'gate' ? 'white' : 'var(--color-text-secondary)',
            border: `1px solid ${activeSection === 'gate' ? '#334155' : 'var(--color-border)'}`,
          }}
        >
          <Shield size={13} />
          <span>阶段闸门确认</span>
          {gates.length > 0 && (
            <span
              style={{
                fontSize: '11px',
                padding: '0 6px',
                borderRadius: '999px',
                background: activeSection === 'gate' ? 'rgba(255,255,255,0.2)' : '#f1f5f9',
                color: activeSection === 'gate' ? 'white' : '#64748b',
              }}
            >
              {confirmedGatesCount}/{gates.length}
            </span>
          )}
        </button>
      </div>

      {/* ══════════════════════════════════════════════════════════════════
          Tab 1: ① 大纲编排与评分覆盖
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'outline' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* Card 1: 大纲编辑器 + 内置可折叠标准章节目录库 */}
          <div
            style={{
              background: 'var(--color-surface)',
              borderRadius: '12px',
              padding: '22px',
              border: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '14px',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>标书大纲编排</h3>
                {outlineNodes.length > 0 && (
                  <span
                    style={{
                      fontSize: '12px',
                      color: '#64748b',
                      background: '#f1f5f9',
                      padding: '2px 8px',
                      borderRadius: '999px',
                    }}
                  >
                    {outlineNodes.length} 个一级章 · 共 {countOutlineNodes(outlineNodes)} 节
                  </span>
                )}
                {outlineDirty && (
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 600,
                      color: '#b45309',
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      padding: '2px 8px',
                      borderRadius: '999px',
                    }}
                  >
                    有未保存修改
                  </span>
                )}
              </div>

              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                <select
                  value={outlineMode}
                  onChange={(e) => setOutlineMode(e.target.value)}
                  style={{
                    padding: '6px 10px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '6px',
                    fontSize: '13px',
                    background: 'white',
                  }}
                >
                  <option value="aligned">对齐评分项模式（推荐）</option>
                  <option value="free">自由模式</option>
                </select>
                <button
                  type="button"
                  onClick={handleGenerateOutline}
                  disabled={loading || !selectedProjectId}
                  style={{
                    padding: '6px 14px',
                    background: loading || !selectedProjectId ? '#94a3b8' : 'var(--color-primary)',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: loading || !selectedProjectId ? 'not-allowed' : 'pointer',
                    fontSize: '13px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  {loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  {loading ? generatingProgress || '生成中...' : 'AI 生成大纲'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowTemplateDrawer((v) => !v)}
                  disabled={!selectedProjectId}
                  style={{
                    padding: '6px 12px',
                    background: showTemplateDrawer ? '#eff6ff' : 'white',
                    color: showTemplateDrawer ? '#1d4ed8' : 'var(--color-text)',
                    border: `1px solid ${showTemplateDrawer ? '#93c5fd' : 'var(--color-border)'}`,
                    borderRadius: '6px',
                    cursor: !selectedProjectId ? 'not-allowed' : 'pointer',
                    fontSize: '13px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  <Layers size={13} />
                  标准章节目录库
                  {showTemplateDrawer ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const newId = `new_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
                    const newNode: OutlineNode = {
                      id: newId,
                      title: '新章节',
                      level: 1,
                      children: [],
                      status: 'pending',
                    };
                    setOutlineNodes((prev) => [...prev, newNode]);
                    setOutlineDirty(true);
                    setEditingNode(newId);
                    setEditText('新章节');
                  }}
                  style={{
                    padding: '6px 12px',
                    background: '#059669',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '13px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  <Plus size={14} /> 添加章节
                </button>
                <button
                  type="button"
                  onClick={handleSaveOutline}
                  disabled={outlineSaving || outlineNodes.length === 0 || !selectedProjectId}
                  title="保存编辑后的大纲并同步章节列表及评分覆盖诊断"
                  style={{
                    padding: '6px 14px',
                    background:
                      outlineSaving || outlineNodes.length === 0
                        ? '#94a3b8'
                        : outlineDirty
                        ? '#d97706'
                        : '#2563eb',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: outlineSaving || outlineNodes.length === 0 ? 'not-allowed' : 'pointer',
                    fontSize: '13px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  {outlineSaving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                  {outlineSaving ? '保存中...' : outlineDirty ? '保存大纲修改' : '保存大纲'}
                </button>
              </div>
            </div>

            {outlineSaveMsg && (
              <div
                style={{
                  marginBottom: '12px',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  fontWeight: 500,
                  background: outlineSaveMsg.type === 'success' ? '#ecfdf5' : '#fef2f2',
                  color: outlineSaveMsg.type === 'success' ? '#065f46' : '#dc2626',
                  border: `1px solid ${outlineSaveMsg.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                {outlineSaveMsg.type === 'success' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                {outlineSaveMsg.text}
              </div>
            )}

            {/* 可折叠「插入标准标书分册目录（原结构模板）」面板 */}
            {showTemplateDrawer && (
              <div
                style={{
                  marginBottom: '16px',
                  padding: '16px',
                  background: '#f8fafc',
                  border: '1px solid #cbd5e1',
                  borderRadius: '10px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '10px', marginBottom: '12px' }}>
                  <div>
                    <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <Layers size={15} color="#2563eb" />
                      插入标准标书分册目录（原结构模板）
                    </div>
                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '4px 0 0 0', lineHeight: 1.55 }}>
                      标准章节目录库：用于快速补充投标函、资格审查材料清单、商务报价表、售后服务等通用标书章节骨架（注：Word 字体字号版式模板在『标书导出』中选择）。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowTemplateDrawer(false)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b', padding: '2px' }}
                    title="收起"
                  >
                    <X size={15} />
                  </button>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(215px, 1fr))', gap: '10px' }}>
                  {STRUCTURE_TEMPLATES.map((tpl) => {
                    const isAppending = structureLoadingKey === `${tpl.key}:append`;
                    const isReplacing = structureLoadingKey === `${tpl.key}:replace`;
                    const busy = structureLoadingKey !== null;
                    return (
                      <div
                        key={tpl.key}
                        style={{
                          padding: '12px',
                          background: 'white',
                          border: '1px solid var(--color-border)',
                          borderRadius: '8px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 600, fontSize: '13px', color: 'var(--color-text)', marginBottom: '3px' }}>
                            {tpl.label}
                          </div>
                          <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>
                            {tpl.desc}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            disabled={busy || !selectedProjectId}
                            onClick={() => void handleApplyStructureTemplate(tpl.key, 'append')}
                            style={{
                              flex: 1,
                              padding: '5px 8px',
                              background: busy ? '#94a3b8' : '#059669',
                              color: 'white',
                              border: 'none',
                              borderRadius: '6px',
                              cursor: busy ? 'not-allowed' : 'pointer',
                              fontSize: '11px',
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: '3px',
                            }}
                          >
                            {isAppending ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
                            {isAppending ? '追加中...' : '追加到大纲'}
                          </button>
                          <button
                            type="button"
                            disabled={busy || !selectedProjectId}
                            onClick={() => void handleApplyStructureTemplate(tpl.key, 'replace')}
                            style={{
                              padding: '5px 8px',
                              background: 'white',
                              color: '#64748b',
                              border: '1px solid var(--color-border)',
                              borderRadius: '6px',
                              cursor: busy ? 'not-allowed' : 'pointer',
                              fontSize: '11px',
                              fontWeight: 500,
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {isReplacing ? '替换中...' : '替换当前大纲'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 大纲树 */}
            {outlineNodes.length > 0 ? (
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: '8px',
                  padding: '10px',
                  maxHeight: '420px',
                  overflow: 'auto',
                  background: '#ffffff',
                }}
              >
                {outlineNodes.map((node) => renderOutlineNode(node))}
              </div>
            ) : (
              <div
                style={{
                  textAlign: 'center',
                  padding: '36px 20px',
                  color: 'var(--color-text-secondary)',
                  fontSize: '13px',
                  background: '#f8fafc',
                  borderRadius: '8px',
                  border: '1px dashed var(--color-border)',
                }}
              >
                <div style={{ marginBottom: '10px' }}>
                  {outlineResult
                    ? '大纲数据格式不匹配，请展开下方原始结果排查'
                    : '尚未创建标书大纲：点击「AI 生成大纲」按评分细则智能编排，或展开「标准章节目录库」快速插入常用分册'}
                </div>
                {!showTemplateDrawer && selectedProjectId && (
                  <button
                    type="button"
                    onClick={() => setShowTemplateDrawer(true)}
                    style={{
                      padding: '6px 12px',
                      background: 'white',
                      color: '#2563eb',
                      border: '1px solid #bfdbfe',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '12px',
                      fontWeight: 500,
                    }}
                  >
                    展开标准章节目录库
                  </button>
                )}
              </div>
            )}

            {/* 底部快捷动作与折叠详情 */}
            <div
              style={{
                marginTop: '14px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', gap: '14px', alignItems: 'center', flexWrap: 'wrap' }}>
                {outlineBasis && (
                  <details>
                    <summary style={{ fontSize: '12px', color: '#2563eb', cursor: 'pointer', userSelect: 'none' }}>
                      查看生成依据（{outlineBasis.mode === 'aligned' ? '对齐评分项模式' : '自由模式'} · 匹配 {outlineBasis.matchedCount} 项）
                    </summary>
                    <div
                      style={{
                        marginTop: '8px',
                        padding: '12px',
                        background: '#f0f9ff',
                        borderRadius: '8px',
                        border: '1px solid #bfdbfe',
                        maxWidth: '720px',
                      }}
                    >
                      {outlineBasis.scoringItems.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          {outlineBasis.scoringItems.map((item, idx) => (
                            <div
                              key={idx}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                fontSize: '12px',
                                padding: '4px 8px',
                                background: 'white',
                                borderRadius: '4px',
                                border: '1px solid #e2e8f0',
                              }}
                            >
                              <span style={{ color: '#059669', fontWeight: 500, minWidth: '120px' }}>{item.item}</span>
                              <span style={{ color: '#94a3b8' }}>→</span>
                              <span style={{ color: '#1e40af' }}>{String(item.score)}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div style={{ fontSize: '12px', color: '#64748b' }}>
                          自由模式或自定义大纲：未绑定初始评分映射，请结合下方「大纲评分项覆盖诊断」查漏补缺。
                        </div>
                      )}
                    </div>
                  </details>
                )}
                {outlineResult && (
                  <details>
                    <summary style={{ fontSize: '12px', color: 'var(--color-text-secondary)', cursor: 'pointer', userSelect: 'none' }}>
                      查看原始 JSON
                    </summary>
                    <CopyableJson data={outlineResult} maxheight="180px" />
                  </details>
                )}
              </div>

              {chapters.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveSection('generate')}
                  style={{
                    padding: '7px 14px',
                    background: '#ecfdf5',
                    color: '#047857',
                    border: '1px solid #a7f3d0',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  大纲就绪，进入「② 章节正文生成与精修」 <ArrowRight size={13} />
                </button>
              )}
            </div>
          </div>

          {/* Card 2: 内置实时「大纲评分项覆盖诊断」 */}
          <div
            style={{
              background: 'var(--color-surface)',
              borderRadius: '12px',
              padding: '22px',
              border: '1px solid var(--color-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: '12px',
                marginBottom: '14px',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Target size={17} color="#059669" />
                  <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>大纲评分项覆盖诊断</h3>
                  {coverageStatus === 'loading' && (
                    <span style={{ fontSize: '12px', color: '#64748b', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <Loader2 size={12} className="animate-spin" /> 实时诊断中...
                    </span>
                  )}
                </div>
                <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: '4px 0 0 0', lineHeight: 1.5 }}>
                  对照『Step 1 招标解读』提取的评分细则，诊断当前大纲是否有对应章节承接每一个得分点，防止因漏写章节而白白丢分。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void evaluateCoverage(selectedProjectId, outlineNodes, false, false)}
                disabled={coverageStatus === 'loading' || coverageSyncing || !selectedProjectId}
                style={{
                  padding: '6px 12px',
                  background: 'white',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: coverageStatus === 'loading' || !selectedProjectId ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <RefreshCw size={13} className={coverageStatus === 'loading' ? 'animate-spin' : ''} />
                重新诊断覆盖率
              </button>
            </div>

            {!selectedProjectId ? (
              <div style={{ padding: '24px', textAlign: 'center', fontSize: '13px', color: 'var(--color-text-secondary)', background: '#f8fafc', borderRadius: '8px' }}>
                请先在顶部选择一个项目
              </div>
            ) : coverageStatus === 'no_matrix' ? (
              <div
                style={{
                  padding: '16px 18px',
                  background: '#f0f9ff',
                  border: '1px solid #bae6fd',
                  borderRadius: '10px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '13px', color: '#0369a1' }}>
                  <Info size={16} style={{ flexShrink: 0 }} />
                  <span>
                    {coverageInfoMsg ||
                      '当前项目暂未提取到评分细则：完成「Step 1 招标解读」后，系统将自动在此诊断大纲对各得分点的覆盖情况。'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('/interpret')}
                  style={{
                    padding: '6px 12px',
                    background: '#0284c7',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  去「招标解读」提取评分细则 <ArrowRight size={12} />
                </button>
              </div>
            ) : coverageStatus === 'error' ? (
              <div
                style={{
                  padding: '14px 16px',
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                  borderRadius: '8px',
                  fontSize: '13px',
                  color: '#92400e',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <AlertTriangle size={15} />
                <span>{coverageInfoMsg || '覆盖率诊断暂时不可用，请稍后点击右上角重试'}</span>
              </div>
            ) : scoreCoverage ? (
              <ScoreCoveragePanel
                scoreCoverage={scoreCoverage}
                outlineNodes={outlineNodes}
                syncing={coverageSyncing}
                feedbackMsg={coverageFeedbackMsg}
                onAddSectionToOutline={handleAddCoverageSection}
                onAddAllUncovered={handleAddAllUncoveredSections}
              />
            ) : (
              <div
                style={{
                  padding: '28px',
                  textAlign: 'center',
                  fontSize: '13px',
                  color: 'var(--color-text-secondary)',
                  background: '#f8fafc',
                  borderRadius: '8px',
                }}
              >
                {coverageStatus === 'loading'
                  ? '正在对照招标评分细则诊断大纲覆盖率...'
                  : '加载、生成或保存大纲后将自动在此展示实时评分覆盖诊断'}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 2: ② 章节正文生成与精修（左右双栏 Master-Detail）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'generate' && (
        <>
          {!selectedProjectId ? (
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '48px 24px',
                border: '1px solid var(--color-border)',
                textAlign: 'center',
                color: 'var(--color-text-secondary)',
                fontSize: '14px',
              }}
            >
              请先在顶部选择一个项目，再进行章节正文生成与精修
            </div>
          ) : chapters.length === 0 ? (
            <div
              style={{
                background: 'var(--color-surface)',
                borderRadius: '12px',
                padding: '48px 24px',
                border: '1px solid var(--color-border)',
                textAlign: 'center',
              }}
            >
              <BookOpen size={36} color="#94a3b8" style={{ margin: '0 auto 12px' }} />
              <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                当前项目还没有章节列表
              </div>
              <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '18px' }}>
                章节来自已保存的标书大纲。请先在「① 大纲编排与评分覆盖」中 AI 生成大纲或插入标准目录并保存。
              </p>
              <button
                type="button"
                onClick={() => setActiveSection('outline')}
                style={{
                  padding: '8px 18px',
                  background: '#059669',
                  color: 'white',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                前往「① 大纲编排与评分覆盖」 <ArrowRight size={14} />
              </button>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '260px minmax(0, 1fr)',
                gap: '16px',
                alignItems: 'start',
              }}
            >
              {/* 左侧栏 (260px)：章节导航列表与一键批量生成 */}
              <div
                style={{
                  background: 'var(--color-surface)',
                  borderRadius: '12px',
                  border: '1px solid var(--color-border)',
                  padding: '14px',
                  position: 'sticky',
                  top: '12px',
                }}
              >
                <div style={{ marginBottom: '12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>章节目录</span>
                    <span style={{ fontSize: '12px', fontWeight: 600, color: '#059669' }}>
                      已完成 {completedChaptersCount}/{chapters.length} 章
                    </span>
                  </div>
                  <div style={{ height: '6px', background: '#e2e8f0', borderRadius: '999px', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${chapters.length > 0 ? Math.round((completedChaptersCount / chapters.length) * 100) : 0}%`,
                        height: '100%',
                        background: '#059669',
                        transition: 'width 0.3s ease',
                      }}
                    />
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)', marginTop: '5px' }}>
                    累计正文约 {totalGeneratedWords.toLocaleString()} 字
                  </div>
                </div>

                {/* 一键批量生成按钮 */}
                <div style={{ marginBottom: '12px' }}>
                  {batchRunning ? (
                    <button
                      type="button"
                      onClick={handleStopStream}
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        background: '#dc2626',
                        color: 'white',
                        border: 'none',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        fontSize: '12px',
                        fontWeight: 600,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                      }}
                    >
                      <Square size={12} /> 停止批量生成
                      {batchProgress ? ` (${batchProgress.index}/${batchProgress.total})` : ''}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleBatchGenerate()}
                      disabled={isStreaming || pendingChaptersCount === 0}
                      title="按顺序自动生成所有未完成章节，已完成章节自动跳过，且自动融合各章已保存的补充素材"
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        background: isStreaming || pendingChaptersCount === 0 ? '#e2e8f0' : '#059669',
                        color: isStreaming || pendingChaptersCount === 0 ? '#64748b' : 'white',
                        border: 'none',
                        borderRadius: '8px',
                        cursor: isStreaming || pendingChaptersCount === 0 ? 'not-allowed' : 'pointer',
                        fontSize: '12px',
                        fontWeight: 600,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                      }}
                    >
                      <Play size={12} />
                      {pendingChaptersCount === 0
                        ? '全部章节已生成'
                        : `一键生成未完成章节 (${pendingChaptersCount})`}
                    </button>
                  )}
                </div>

                {/* 章节列表 */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                    maxHeight: 'calc(100vh - 300px)',
                    overflowY: 'auto',
                    paddingRight: '2px',
                  }}
                >
                  {chapters.map((ch, idx) => {
                    const isActive = ch.id === selectedChapterId;
                    const isGenerated = ch.status === 'generated';
                    const isPartial = ch.status === 'partial';
                    const showSupplementTag =
                      Boolean(ch.has_supplement) || (isActive && Boolean(chapterSupplement.trim()));

                    return (
                      <button
                        key={ch.id}
                        type="button"
                        disabled={isStreaming || batchRunning}
                        onClick={() => setSelectedChapterId(ch.id)}
                        title={isStreaming || batchRunning ? '正在生成中，停止后可切换章节' : ch.title}
                        style={{
                          textAlign: 'left',
                          padding: '9px 10px',
                          borderRadius: '8px',
                          border: isActive ? '1px solid #059669' : '1px solid var(--color-border)',
                          borderLeft: isActive ? '3px solid #059669' : '1px solid var(--color-border)',
                          background: isActive ? '#ecfdf5' : 'white',
                          cursor: isStreaming || batchRunning ? 'not-allowed' : 'pointer',
                          opacity: (isStreaming || batchRunning) && !isActive ? 0.65 : 1,
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <div
                          style={{
                            fontSize: '13px',
                            fontWeight: isActive ? 600 : 500,
                            color: isActive ? '#065f46' : 'var(--color-text)',
                            lineHeight: 1.4,
                            marginBottom: '5px',
                            wordBreak: 'break-word',
                          }}
                        >
                          {idx + 1}. {ch.title}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                          {isGenerated ? (
                            <span
                              style={{
                                fontSize: '10px',
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: '999px',
                                background: '#d1fae5',
                                color: '#047857',
                              }}
                            >
                              已生成 · {ch.word_count || 0}字
                            </span>
                          ) : isPartial ? (
                            <span
                              style={{
                                fontSize: '10px',
                                fontWeight: 600,
                                padding: '1px 6px',
                                borderRadius: '999px',
                                background: '#fef3c7',
                                color: '#b45309',
                              }}
                            >
                              草稿/部分 · {ch.word_count || 0}字
                            </span>
                          ) : (
                            <span
                              style={{
                                fontSize: '10px',
                                fontWeight: 500,
                                padding: '1px 6px',
                                borderRadius: '999px',
                                background: '#f1f5f9',
                                color: '#64748b',
                              }}
                            >
                              待生成
                            </span>
                          )}
                          {showSupplementTag && (
                            <span
                              style={{
                                fontSize: '10px',
                                fontWeight: 500,
                                padding: '1px 6px',
                                borderRadius: '999px',
                                background: '#eff6ff',
                                color: '#1d4ed8',
                                border: '1px solid #bfdbfe',
                              }}
                            >
                              含补充素材
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 右侧栏 (1fr)：当前章节创作工作台 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
                {/* 批量生成进行中提示条 */}
                {batchRunning && batchProgress && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      padding: '10px 14px',
                      background: '#ecfdf5',
                      border: '1px solid #a7f3d0',
                      borderRadius: '10px',
                      fontSize: '13px',
                      color: '#065f46',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Loader2 size={14} className="animate-spin" />
                      <span>
                        正在批量生成 第 {batchProgress.index}/{batchProgress.total} 章：
                        <strong>{batchProgress.title}</strong>
                      </span>
                    </div>
                    <span style={{ fontSize: '11px', color: '#047857' }}>点击停止可随时中止，已完成章节保留</span>
                  </div>
                )}

                {/* 当前章节顶部操作栏 */}
                <div
                  style={{
                    background: 'var(--color-surface)',
                    borderRadius: '12px',
                    border: '1px solid var(--color-border)',
                    padding: '16px 18px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <h3 style={{ fontSize: '16px', fontWeight: 700, margin: 0, color: 'var(--color-text)' }}>
                          {selectedChapter ? selectedChapter.title : '请选择章节'}
                        </h3>
                        {selectedChapter && (
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: 600,
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background:
                                selectedChapter.status === 'generated'
                                  ? '#ecfdf5'
                                  : selectedChapter.status === 'partial'
                                  ? '#fffbeb'
                                  : '#f1f5f9',
                              color:
                                selectedChapter.status === 'generated'
                                  ? '#059669'
                                  : selectedChapter.status === 'partial'
                                  ? '#b45309'
                                  : '#64748b',
                            }}
                          >
                            {selectedChapter.status === 'generated'
                              ? `已生成 · ${selectedChapter.word_count || 0}字`
                              : selectedChapter.status === 'partial'
                              ? `草稿/部分 · ${selectedChapter.word_count || 0}字`
                              : '待生成'}
                          </span>
                        )}
                        {chapterHasIllustration && (
                          <span
                            style={{
                              fontSize: '11px',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                            }}
                          >
                            <ImageIcon size={11} /> 已绑定配图
                          </span>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <select
                        value={genMode}
                        onChange={(e) => setGenMode(e.target.value)}
                        disabled={isStreaming || batchRunning}
                        style={{
                          padding: '6px 10px',
                          border: '1px solid var(--color-border)',
                          borderRadius: '7px',
                          fontSize: '12px',
                          background: 'white',
                        }}
                      >
                        <option value="A">A模式（知识库+大纲）</option>
                        <option value="B">B模式（纯知识库）</option>
                        <option value="C">C模式（纯大纲）</option>
                        <option value="D">D模式（自由生成）</option>
                      </select>

                      <button
                        type="button"
                        onClick={() => setShowIllustrationConfig((v) => !v)}
                        style={{
                          padding: '6px 10px',
                          background: enableIllustration ? '#eff6ff' : 'white',
                          color: enableIllustration ? '#1d4ed8' : 'var(--color-text-secondary)',
                          border: `1px solid ${enableIllustration ? '#93c5fd' : 'var(--color-border)'}`,
                          borderRadius: '7px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                        }}
                      >
                        <ImageIcon size={13} />
                        AI 配图
                        {enableIllustration && (
                          <span style={{ fontSize: '10px', fontWeight: 700, color: '#059669' }}>已开</span>
                        )}
                      </button>

                      {isStreaming ? (
                        <button
                          type="button"
                          onClick={handleStopStream}
                          style={{
                            padding: '7px 14px',
                            background: '#dc2626',
                            color: 'white',
                            border: 'none',
                            borderRadius: '7px',
                            cursor: 'pointer',
                            fontSize: '13px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Square size={12} /> 停止生成
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={batchRunning || !selectedChapterId}
                          onClick={() =>
                            void handleStreamGenerate(selectedChapterId, {
                              useExistingContent: false,
                            })
                          }
                          style={{
                            padding: '7px 14px',
                            background: batchRunning || !selectedChapterId ? '#94a3b8' : 'var(--color-primary)',
                            color: 'white',
                            border: 'none',
                            borderRadius: '7px',
                            cursor: batchRunning || !selectedChapterId ? 'not-allowed' : 'pointer',
                            fontSize: '13px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Play size={13} />
                          {streamContent.trim() ? '重新生成本章' : 'AI 生成本章'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 可折叠 AI 配图设置区 */}
                  {showIllustrationConfig && (
                    <div
                      style={{
                        marginTop: '14px',
                        padding: '14px',
                        background: '#f0f9ff',
                        borderRadius: '10px',
                        border: '1px solid #bfdbfe',
                      }}
                    >
                      {(() => {
                        const activeSummary = aiImageActiveBinding
                          ? `${aiImageActiveBinding.provider_name || aiImageActiveBinding.provider_id}${aiImageActiveBinding.model ? ` · ${aiImageActiveBinding.model}` : ''}`
                          : '内置免费配图';
                        const selectedProviderInfo = aiImageProvider
                          ? aiImageProviders.find((p) => p.id === aiImageProvider) || null
                          : null;
                        const effectiveConfigured = aiImageProvider
                          ? Boolean(selectedProviderInfo?.configured)
                          : aiImageActiveBinding
                          ? Boolean(aiImageActiveBinding.configured)
                          : true;

                        return (
                          <>
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                marginBottom: enableIllustration ? '12px' : '0',
                                gap: '10px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <ImageIcon size={16} color="#2563eb" />
                                <span style={{ fontSize: '13px', fontWeight: 600, color: '#1e40af' }}>
                                  AI 配图设置（导出 Word/PDF 自动嵌入插图）
                                </span>
                                <span
                                  style={{
                                    fontSize: '11px',
                                    padding: '2px 8px',
                                    borderRadius: '999px',
                                    background: 'white',
                                    color: '#1e40af',
                                    border: '1px solid #bfdbfe',
                                  }}
                                >
                                  {aiImageProvidersLoading ? '读取默认配置...' : `默认：${activeSummary}`}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                <button
                                  type="button"
                                  onClick={() => navigate('/settings?tab=llm')}
                                  style={{
                                    padding: '4px 9px',
                                    background: 'white',
                                    color: '#2563eb',
                                    border: '1px solid #bfdbfe',
                                    borderRadius: '6px',
                                    cursor: 'pointer',
                                    fontSize: '11px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                  }}
                                >
                                  <Settings size={11} /> 前往模型配置
                                </button>
                                <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px', fontWeight: 600 }}>
                                  <input
                                    type="checkbox"
                                    checked={enableIllustration}
                                    onChange={(e) => setEnableIllustration(e.target.checked)}
                                    style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                                  />
                                  启用 AI 配图
                                </label>
                              </div>
                            </div>

                            {enableIllustration && (
                              <>
                                <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr 1fr', gap: '10px' }}>
                                  <div>
                                    <label style={{ fontSize: '11px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>
                                      配图供应商
                                    </label>
                                    <select
                                      value={aiImageProvider}
                                      onChange={(e) => setAiImageProvider(e.target.value)}
                                      style={{
                                        width: '100%',
                                        padding: '6px 8px',
                                        border: '1px solid #bfdbfe',
                                        borderRadius: '6px',
                                        fontSize: '12px',
                                        background: 'white',
                                      }}
                                    >
                                      <option value="">跟随平台默认配置（{activeSummary}）</option>
                                      {aiImageProviders.map((p) => (
                                        <option key={p.id} value={p.id}>
                                          {p.display_name || p.name}
                                          {p.configured ? '' : '（未配置 Key）'}
                                        </option>
                                      ))}
                                    </select>
                                    {!effectiveConfigured && (
                                      <div style={{ fontSize: '11px', color: '#b45309', marginTop: '3px' }}>
                                        该供应商尚未配置 Key，请前往模型配置完成设置
                                      </div>
                                    )}
                                  </div>
                                  <div>
                                    <label style={{ fontSize: '11px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>
                                      配图尺寸
                                    </label>
                                    <select
                                      value={aiImageSize}
                                      onChange={(e) => setAiImageSize(e.target.value)}
                                      style={{
                                        width: '100%',
                                        padding: '6px 8px',
                                        border: '1px solid #bfdbfe',
                                        borderRadius: '6px',
                                        fontSize: '12px',
                                        background: 'white',
                                      }}
                                    >
                                      <option value="landscape_16_9">横版 16:9（推荐）</option>
                                      <option value="landscape_4_3">横版 4:3</option>
                                      <option value="portrait_4_3">竖版 4:3</option>
                                      <option value="portrait_16_9">竖版 16:9</option>
                                      <option value="square_hd">方形 高清</option>
                                      <option value="square">方形</option>
                                    </select>
                                  </div>
                                  <div>
                                    <label style={{ fontSize: '11px', color: '#1e40af', display: 'block', marginBottom: '4px' }}>
                                      去水印
                                    </label>
                                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '12px', paddingTop: '6px' }}>
                                      <input
                                        type="checkbox"
                                        checked={removeWatermark}
                                        onChange={(e) => setRemoveWatermark(e.target.checked)}
                                        style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                                      />
                                      自动去水印
                                    </label>
                                  </div>
                                </div>

                                <div style={{ marginTop: '10px', display: 'flex', gap: '8px', alignItems: 'center' }}>
                                  <input
                                    type="text"
                                    value={aiImagePrompt}
                                    onChange={(e) => setAiImagePrompt(e.target.value)}
                                    placeholder="自定义配图描述（留空则根据章节标题自动生成）"
                                    style={{
                                      flex: 1,
                                      padding: '6px 10px',
                                      border: '1px solid #bfdbfe',
                                      borderRadius: '6px',
                                      fontSize: '12px',
                                      background: 'white',
                                    }}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => void handleGenerateAiImage()}
                                    disabled={aiImageLoading || !aiImagePrompt.trim()}
                                    style={{
                                      padding: '6px 12px',
                                      background: aiImageLoading || !aiImagePrompt.trim() ? '#94a3b8' : '#2563eb',
                                      color: 'white',
                                      border: 'none',
                                      borderRadius: '6px',
                                      cursor: aiImageLoading || !aiImagePrompt.trim() ? 'not-allowed' : 'pointer',
                                      fontSize: '12px',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '4px',
                                      whiteSpace: 'nowrap',
                                    }}
                                  >
                                    {aiImageLoading ? <Loader2 size={12} className="animate-spin" /> : <ImageIcon size={12} />}
                                    {aiImageLoading ? '生成中...' : '预览配图'}
                                  </button>
                                </div>

                                {aiImageResult && (
                                  <div style={{ marginTop: '10px', display: 'flex', gap: '12px', alignItems: 'flex-start' }}>
                                    <img
                                      src={aiImageResult}
                                      alt="AI配图预览"
                                      style={{
                                        width: '180px',
                                        height: '108px',
                                        objectFit: 'cover',
                                        borderRadius: '6px',
                                        border: '1px solid #bfdbfe',
                                      }}
                                    />
                                    <div style={{ flex: 1 }}>
                                      <div style={{ fontSize: '12px', color: '#059669', marginBottom: '4px' }}>
                                        已绑定至当前章节，导出文档时自动插入
                                      </div>
                                      {aiImageHistory.length > 1 && (
                                        <div style={{ marginTop: '6px', display: 'flex', gap: '6px' }}>
                                          {aiImageHistory.slice(0, 4).map((item, idx) => (
                                            <img
                                              key={idx}
                                              src={item.url}
                                              alt={item.prompt}
                                              onClick={() => setAiImageResult(item.url)}
                                              style={{
                                                width: '44px',
                                                height: '32px',
                                                objectFit: 'cover',
                                                borderRadius: '4px',
                                                cursor: 'pointer',
                                                border: '1px solid #bfdbfe',
                                              }}
                                            />
                                          ))}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}
                              </>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  )}
                </div>

                {/* A. 自动同步的「本章关联招标要点参考」（替代误放的「提取实质性要求」按钮） */}
                {hasChapterHints ? (
                  <div
                    style={{
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      borderRadius: '10px',
                      padding: '12px 14px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '10px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setHintsExpanded((v) => !v)}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '13px',
                          fontWeight: 600,
                          color: '#92400e',
                          textAlign: 'left',
                        }}
                      >
                        {hintsExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                        <span>📌 本章关联得分点与 ★/▲ 实质性要求（已自动从招标解读同步并注入 AI）</span>
                        {scoringHintsCount > 0 && (
                          <span
                            style={{
                              fontSize: '11px',
                              padding: '1px 7px',
                              borderRadius: '999px',
                              background: '#fef3c7',
                              color: '#b45309',
                              border: '1px solid #fcd34d',
                            }}
                          >
                            得分点 {scoringHintsCount}
                          </span>
                        )}
                        {mandatoryHintsCount > 0 && (
                          <span
                            style={{
                              fontSize: '11px',
                              padding: '1px 7px',
                              borderRadius: '999px',
                              background: '#fef2f2',
                              color: '#dc2626',
                              border: '1px solid #fecaca',
                            }}
                          >
                            ★/▲ 参数 {mandatoryHintsCount}
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => navigate('/interpret')}
                        style={{
                          background: 'none',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          fontSize: '12px',
                          fontWeight: 500,
                          color: '#b45309',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '3px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        去「招标解读」查看全部实质性要求 <ArrowRight size={12} />
                      </button>
                    </div>

                    {hintsExpanded && (
                      <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                        {scoringHintsCount > 0 && (
                          <div>
                            <div style={{ fontSize: '12px', fontWeight: 600, color: '#78350f', marginBottom: '6px' }}>
                              关联评分得分点（{scoringHintsCount} 项）
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                              {chapterHints?.scoring_points?.map((sp, idx) => (
                                <div
                                  key={`${sp.item}-${idx}`}
                                  style={{
                                    padding: '7px 10px',
                                    background: 'white',
                                    borderRadius: '6px',
                                    border: '1px solid #fde68a',
                                    fontSize: '12px',
                                    lineHeight: 1.5,
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                    {sp.category && (
                                      <span style={{ fontSize: '10px', padding: '1px 6px', borderRadius: '4px', background: '#f1f5f9', color: '#334155' }}>
                                        {sp.category}
                                      </span>
                                    )}
                                    <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>{sp.item}</span>
                                    {sp.score !== undefined && (
                                      <span style={{ fontSize: '11px', fontWeight: 700, color: '#1d4ed8' }}>{sp.score}分</span>
                                    )}
                                    {sp.clause_no && (
                                      <span style={{ fontSize: '11px', color: '#64748b' }}>{sp.clause_no}</span>
                                    )}
                                  </div>
                                  {sp.full_score_criteria && (
                                    <div style={{ color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                                      满分标准：{sp.full_score_criteria}
                                    </div>
                                  )}
                                  {sp.evidence_or_focus && (
                                    <div style={{ color: '#047857', fontSize: '11px', marginTop: '2px' }}>
                                      得分抓手：{sp.evidence_or_focus}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {mandatoryHintsCount > 0 && (
                          <div>
                            <div style={{ fontSize: '12px', fontWeight: 600, color: '#991b1b', marginBottom: '6px' }}>
                              关联 ★/▲ 实质性技术参数（{mandatoryHintsCount} 项）
                            </div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                              {chapterHints?.mandatory_params?.map((mp, idx) => {
                                const isStar = mp.marker === '★' || mp.requirement.startsWith('★');
                                return (
                                  <div
                                    key={`mp-${idx}`}
                                    style={{
                                      padding: '7px 10px',
                                      background: isStar ? '#fffafa' : 'white',
                                      borderRadius: '6px',
                                      border: `1px solid ${isStar ? '#fecaca' : '#fde68a'}`,
                                      fontSize: '12px',
                                      lineHeight: 1.5,
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      <span
                                        style={{
                                          fontSize: '10px',
                                          fontWeight: 700,
                                          padding: '1px 6px',
                                          borderRadius: '999px',
                                          background: isStar ? '#fef2f2' : '#fffbeb',
                                          color: isStar ? '#dc2626' : '#d97706',
                                          border: `1px solid ${isStar ? '#fecaca' : '#fde68a'}`,
                                        }}
                                      >
                                        {mp.marker || (isStar ? '★' : '▲')}
                                      </span>
                                      {mp.module && (
                                        <span style={{ fontSize: '11px', color: '#1d4ed8', fontWeight: 500 }}>
                                          [{mp.module}]
                                        </span>
                                      )}
                                      {mp.clause_no && (
                                        <span style={{ fontSize: '11px', color: '#64748b' }}>{mp.clause_no}</span>
                                      )}
                                    </div>
                                    <div style={{ color: 'var(--color-text)', marginTop: '3px' }}>{mp.requirement}</div>
                                    {mp.evidence_required && (
                                      <div style={{ fontSize: '11px', color: '#b45309', marginTop: '2px' }}>
                                        须提供佐证：{mp.evidence_required}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 12px',
                      background: '#f8fafc',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                      flexWrap: 'wrap',
                      gap: '8px',
                    }}
                  >
                    <span>提示：招标实质性要求与评分要点会在撰写时自动同步至对应章节。</span>
                    <button
                      type="button"
                      onClick={() => navigate('/interpret')}
                      style={{
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        cursor: 'pointer',
                        fontSize: '12px',
                        color: '#2563eb',
                        fontWeight: 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '3px',
                      }}
                    >
                      去「招标解读」查看全部实质性要求 <ArrowRight size={12} />
                    </button>
                  </div>
                )}

                {/* B. 本章补充说明与自有素材 + C. 按修改建议重新生成（紧凑双卡协同） */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  {/* 本章补充说明与自有素材 */}
                  <div
                    style={{
                      background: 'var(--color-surface)',
                      borderRadius: '10px',
                      border: '1px solid var(--color-border)',
                      padding: '14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <FileText size={14} color="#2563eb" />
                        <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                          本章补充说明与自有素材
                        </span>
                        {supplementDirty && (
                          <span
                            style={{
                              fontSize: '10px',
                              fontWeight: 600,
                              padding: '1px 6px',
                              borderRadius: '999px',
                              background: '#fffbeb',
                              color: '#b45309',
                              border: '1px solid #fde68a',
                            }}
                          >
                            未保存
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSaveSupplement()}
                        disabled={supplementSaving || isStreaming || !selectedChapterId}
                        style={{
                          padding: '4px 10px',
                          background: supplementDirty ? '#2563eb' : 'white',
                          color: supplementDirty ? 'white' : '#475569',
                          border: `1px solid ${supplementDirty ? '#2563eb' : 'var(--color-border)'}`,
                          borderRadius: '6px',
                          cursor: supplementSaving || isStreaming ? 'not-allowed' : 'pointer',
                          fontSize: '11px',
                          fontWeight: 500,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                      >
                        {supplementSaving ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
                        保存补充说明
                      </button>
                    </div>
                    <p style={{ fontSize: '11px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.5 }}>
                      可输入本章拟投入的具体产品型号、企业独有优势、团队配置、核心承诺指标等补充信息；AI 生成或重写时将自动融合，也可单独保存。
                    </p>
                    <textarea
                      rows={3}
                      value={chapterSupplement}
                      disabled={isStreaming}
                      onChange={(e) => {
                        setChapterSupplement(e.target.value);
                        setSupplementDirty(true);
                      }}
                      placeholder="例如：核心交换机拟采用华为 CE6885-48YS8CQ，配置双电源冗余；项目经理具备 10 年以上政务云交付经验，提供 7×24 小时本地驻场服务..."
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        border: '1px solid var(--color-border)',
                        borderRadius: '7px',
                        fontSize: '12px',
                        lineHeight: 1.6,
                        resize: 'vertical',
                        background: isStreaming ? '#f8fafc' : 'white',
                        fontFamily: 'inherit',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>

                  {/* ✨ 输入修改建议重新生成 */}
                  <div
                    style={{
                      background: 'var(--color-surface)',
                      borderRadius: '10px',
                      border: '1px solid var(--color-border)',
                      padding: '14px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <Sparkles size={14} color="#7c3aed" />
                        <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                          ✨ 输入修改建议重新生成
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        {revisionInstruction.trim() && (
                          <button
                            type="button"
                            onClick={() => setRevisionInstruction('')}
                            disabled={isStreaming}
                            style={{
                              background: 'none',
                              border: 'none',
                              fontSize: '11px',
                              color: '#64748b',
                              cursor: 'pointer',
                              padding: '2px 4px',
                            }}
                          >
                            清空
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={
                            isStreaming ||
                            batchRunning ||
                            !selectedChapterId ||
                            !revisionInstruction.trim()
                          }
                          onClick={() =>
                            void handleStreamGenerate(selectedChapterId, {
                              revisionInstruction: revisionInstruction.trim(),
                              useExistingContent: Boolean(streamContent.trim()),
                            })
                          }
                          title={
                            revisionInstruction.trim()
                              ? streamContent.trim()
                                ? '基于当前已有正文，按您的修改建议重写完整章节'
                                : '按您的写作建议生成本章正文'
                              : '请先输入或点选下方快捷修改建议'
                          }
                          style={{
                            padding: '4px 11px',
                            background:
                              isStreaming || batchRunning || !revisionInstruction.trim()
                                ? '#cbd5e1'
                                : '#7c3aed',
                            color: 'white',
                            border: 'none',
                            borderRadius: '6px',
                            cursor:
                              isStreaming || batchRunning || !revisionInstruction.trim()
                                ? 'not-allowed'
                                : 'pointer',
                            fontSize: '11px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                          }}
                        >
                          <RefreshCw size={11} />
                          按建议重新生成
                        </button>
                      </div>
                    </div>

                    {/* 快捷修改建议胶囊 */}
                    <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                      {QUICK_REVISION_CHIPS.map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          disabled={isStreaming}
                          onClick={() => handleAppendRevisionChip(chip)}
                          style={{
                            padding: '2px 8px',
                            borderRadius: '999px',
                            fontSize: '11px',
                            background: '#f5f3ff',
                            color: '#6d28d9',
                            border: '1px solid #ddd6fe',
                            cursor: isStreaming ? 'not-allowed' : 'pointer',
                          }}
                        >
                          + {chip}
                        </button>
                      ))}
                    </div>

                    <textarea
                      rows={2}
                      value={revisionInstruction}
                      disabled={isStreaming}
                      onChange={(e) => setRevisionInstruction(e.target.value)}
                      placeholder="输入您的修改建议（例如：补充双活容灾架构切换流程，将售后响应时间明确为 30 分钟内响应、2 小时到场）..."
                      style={{
                        width: '100%',
                        padding: '8px 10px',
                        border: '1px solid var(--color-border)',
                        borderRadius: '7px',
                        fontSize: '12px',
                        lineHeight: 1.6,
                        resize: 'vertical',
                        background: isStreaming ? '#f8fafc' : 'white',
                        fontFamily: 'inherit',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                </div>

                {/* 保存/重写即时提示 */}
                {chapterSaveMsg && (
                  <div
                    style={{
                      padding: '8px 12px',
                      borderRadius: '8px',
                      fontSize: '12px',
                      fontWeight: 500,
                      background: chapterSaveMsg.type === 'success' ? '#ecfdf5' : '#fef2f2',
                      color: chapterSaveMsg.type === 'success' ? '#065f46' : '#dc2626',
                      border: `1px solid ${chapterSaveMsg.type === 'success' ? '#a7f3d0' : '#fecaca'}`,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    {chapterSaveMsg.type === 'success' ? (
                      <CheckCircle2 size={14} />
                    ) : (
                      <AlertTriangle size={14} />
                    )}
                    {chapterSaveMsg.text}
                  </div>
                )}

                {/* D. 当前章节正文展示与手动直接编辑区 */}
                <div
                  style={{
                    background: 'var(--color-surface)',
                    borderRadius: '12px',
                    border: '1px solid var(--color-border)',
                    overflow: 'hidden',
                  }}
                >
                  {/* 正文工具栏 */}
                  <div
                    style={{
                      padding: '10px 16px',
                      background: '#f8fafc',
                      borderBottom: '1px solid var(--color-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '10px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                        章节正文
                      </span>
                      {isStreaming ? (
                        <span
                          style={{
                            fontSize: '12px',
                            color: '#059669',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            fontWeight: 500,
                          }}
                        >
                          <Loader2 size={13} className="animate-spin" />
                          正在流式生成中（{streamContent.length} 字）...
                        </span>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                          当前共 {streamContent.trim().length} 字
                        </span>
                      )}
                      {contentDirty && !isStreaming && (
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '1px 8px',
                            borderRadius: '999px',
                            background: '#fffbeb',
                            color: '#b45309',
                            border: '1px solid #fde68a',
                          }}
                        >
                          有未保存修改
                        </span>
                      )}
                    </div>

                    {!isStreaming && (streamContent || manualEditMode) && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        {/* 预览 / 手动编辑切换 */}
                        <div
                          style={{
                            display: 'inline-flex',
                            background: '#e2e8f0',
                            borderRadius: '7px',
                            padding: '2px',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => setManualEditMode(false)}
                            style={{
                              padding: '4px 10px',
                              borderRadius: '5px',
                              border: 'none',
                              cursor: 'pointer',
                              fontSize: '12px',
                              fontWeight: 500,
                              background: !manualEditMode ? 'white' : 'transparent',
                              color: !manualEditMode ? 'var(--color-text)' : '#475569',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                            }}
                          >
                            <Eye size={12} /> 预览模式
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setManualEditMode(true);
                              setTimeout(() => manualEditorRef.current?.focus(), 0);
                            }}
                            style={{
                              padding: '4px 10px',
                              borderRadius: '5px',
                              border: 'none',
                              cursor: 'pointer',
                              fontSize: '12px',
                              fontWeight: 500,
                              background: manualEditMode ? 'white' : 'transparent',
                              color: manualEditMode ? '#059669' : '#475569',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                            }}
                          >
                            <Edit3 size={12} /> 手动编辑补充
                          </button>
                        </div>

                        {streamContent && (
                          <button
                            type="button"
                            onClick={() => void handleCopyContent()}
                            style={{
                              padding: '5px 10px',
                              background: contentCopied ? '#ecfdf5' : 'white',
                              color: contentCopied ? '#059669' : '#475569',
                              border: `1px solid ${contentCopied ? '#a7f3d0' : 'var(--color-border)'}`,
                              borderRadius: '6px',
                              cursor: 'pointer',
                              fontSize: '12px',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                            }}
                          >
                            {contentCopied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
                            {contentCopied ? '已复制' : '复制正文'}
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => void handleSaveChapterContent()}
                          disabled={chapterSaving || !selectedChapterId}
                          style={{
                            padding: '5px 12px',
                            background: contentDirty ? '#059669' : '#2563eb',
                            color: 'white',
                            border: 'none',
                            borderRadius: '6px',
                            cursor: chapterSaving ? 'not-allowed' : 'pointer',
                            fontSize: '12px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '4px',
                          }}
                        >
                          {chapterSaving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                          {chapterSaving ? '保存中...' : '保存正文修改'}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 正文主体区 */}
                  {chapterLoading && !isStreaming ? (
                    <div
                      style={{
                        padding: '72px 24px',
                        textAlign: 'center',
                        color: 'var(--color-text-secondary)',
                        fontSize: '13px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: '10px',
                      }}
                    >
                      <Loader2 size={22} className="animate-spin" color="#059669" />
                      <span>正在加载本章正文与关联招标要点...</span>
                    </div>
                  ) : !isStreaming && !streamContent && !manualEditMode ? (
                    <div style={{ padding: '64px 24px', textAlign: 'center' }}>
                      <PenTool size={32} color="#94a3b8" style={{ margin: '0 auto 12px' }} />
                      <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                        本章尚未生成正文
                      </div>
                      <p
                        style={{
                          fontSize: '13px',
                          color: 'var(--color-text-secondary)',
                          maxWidth: '460px',
                          margin: '0 auto 20px',
                          lineHeight: 1.6,
                        }}
                      >
                        可先在上方补充本章专有产品/团队/承诺素材，让 AI 结合招标要求撰写；也可以直接手动编写或粘贴已有文稿。
                      </p>
                      <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          disabled={batchRunning || !selectedChapterId}
                          onClick={() =>
                            void handleStreamGenerate(selectedChapterId, {
                              revisionInstruction: revisionInstruction.trim() || undefined,
                              useExistingContent: false,
                            })
                          }
                          style={{
                            padding: '9px 18px',
                            background: '#059669',
                            color: 'white',
                            border: 'none',
                            borderRadius: '8px',
                            cursor: batchRunning ? 'not-allowed' : 'pointer',
                            fontSize: '13px',
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                          }}
                        >
                          <Sparkles size={14} /> AI 生成本章正文
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setManualEditMode(true);
                            setTimeout(() => manualEditorRef.current?.focus(), 0);
                          }}
                          style={{
                            padding: '9px 18px',
                            background: 'white',
                            color: 'var(--color-text)',
                            border: '1px solid var(--color-border)',
                            borderRadius: '8px',
                            cursor: 'pointer',
                            fontSize: '13px',
                            fontWeight: 500,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '6px',
                          }}
                        >
                          <Edit3 size={14} /> 直接手动编写/粘贴内容
                        </button>
                      </div>
                    </div>
                  ) : manualEditMode && !isStreaming ? (
                    <div style={{ padding: '14px' }}>
                      <textarea
                        ref={manualEditorRef}
                        value={streamContent}
                        onChange={(e) => {
                          setStreamContent(e.target.value);
                          setContentDirty(true);
                        }}
                        placeholder="在此直接输入、补充修改或粘贴本章正文内容，完成后点击右上角「保存正文修改」..."
                        style={{
                          width: '100%',
                          minHeight: '460px',
                          padding: '14px',
                          border: '1px solid #cbd5e1',
                          borderRadius: '8px',
                          fontSize: '14px',
                          lineHeight: 1.85,
                          color: 'var(--color-text)',
                          fontFamily: 'inherit',
                          resize: 'vertical',
                          outline: 'none',
                          boxSizing: 'border-box',
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      style={{
                        padding: '20px 22px',
                        minHeight: '380px',
                        maxHeight: '640px',
                        overflowY: 'auto',
                        fontSize: '14px',
                        lineHeight: 1.85,
                        whiteSpace: 'pre-wrap',
                        color: 'var(--color-text)',
                      }}
                    >
                      {streamContent}
                      {isStreaming && <span style={{ animation: 'blink 1s infinite' }}>▊</span>}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          次要视图: 阶段闸门确认（高级流程放行）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'gate' && (
        <div
          style={{
            background: 'var(--color-surface)',
            borderRadius: '12px',
            padding: '24px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, margin: 0 }}>阶段闸门确认</h3>
            <button
              type="button"
              onClick={() => setActiveSection('outline')}
              style={{
                padding: '5px 12px',
                background: 'white',
                color: 'var(--color-text-secondary)',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '12px',
              }}
            >
              返回标书工作台
            </button>
          </div>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
            闸门为各阶段 AI 产出后的人工放行记录：核对大纲、正文等阶段成果后点击「确认通过」留痕归档。
          </p>

          {gates.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {gates.map((gate, idx) => (
                <div
                  key={gate.stage}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '16px',
                    border: '1px solid var(--color-border)',
                    borderRadius: '8px',
                    background:
                      gate.status === 'confirmed'
                        ? '#ecfdf5'
                        : gate.status === 'blocked'
                        ? '#fef2f2'
                        : '#f8fafc',
                    gap: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1 }}>
                    <div
                      style={{
                        width: '32px',
                        height: '32px',
                        borderRadius: '50%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background:
                          gate.status === 'confirmed'
                            ? '#059669'
                            : gate.status === 'blocked'
                            ? '#dc2626'
                            : '#94a3b8',
                        color: 'white',
                        fontSize: '14px',
                        fontWeight: 600,
                        flexShrink: 0,
                      }}
                    >
                      {idx + 1}
                    </div>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: '14px' }}>{gate.label}</div>
                      {gate.items && gate.items.length > 0 && (
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                          检查项：{gate.items.join('、')}
                        </div>
                      )}
                      {(() => {
                        const preview = getGatePreview(gate.stage);
                        if (!preview) return null;
                        return (
                          <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '12px', color: 'var(--color-text)' }}>{preview.text}</span>
                            {preview.jumpTo && gate.status === 'pending' && (
                              <button
                                type="button"
                                onClick={() => setActiveSection(preview.jumpTo!)}
                                style={{
                                  padding: '2px 10px',
                                  background: 'transparent',
                                  color: '#2563eb',
                                  border: '1px solid #93c5fd',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  fontSize: '12px',
                                }}
                              >
                                {preview.jumpLabel}
                              </button>
                            )}
                          </div>
                        );
                      })()}
                      {gate.status === 'confirmed' && gate.review?.timestamp && (
                        <div style={{ fontSize: '12px', color: '#059669', marginTop: '4px' }}>
                          {gate.review.reviewer ? `${gate.review.reviewer} ` : ''}于{' '}
                          {new Date(gate.review.timestamp).toLocaleString()} 确认
                          {gate.review.notes ? `：${gate.review.notes}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span
                      style={{
                        fontSize: '12px',
                        padding: '4px 10px',
                        borderRadius: '12px',
                        background:
                          gate.status === 'confirmed'
                            ? '#d1fae5'
                            : gate.status === 'blocked'
                            ? '#fee2e2'
                            : '#e2e8f0',
                        color:
                          gate.status === 'confirmed'
                            ? '#059669'
                            : gate.status === 'blocked'
                            ? '#dc2626'
                            : '#64748b',
                      }}
                    >
                      {gate.status === 'confirmed' ? '已确认' : gate.status === 'blocked' ? '已阻断' : '待确认'}
                    </span>
                    {gate.status === 'pending' && (
                      <button
                        type="button"
                        onClick={() => void handleConfirmGate(gate.stage)}
                        style={{
                          padding: '6px 14px',
                          background: '#059669',
                          color: 'white',
                          border: 'none',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                        }}
                      >
                        确认通过
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '40px', color: 'var(--color-text-secondary)', fontSize: '14px' }}>
              暂无闸门信息，请先选择项目并生成大纲
            </div>
          )}
        </div>
      )}

      {/* 全局错误提示条 */}
      {error && (
        <div
          style={{
            marginTop: '16px',
            padding: '12px 14px',
            background: '#fef2f2',
            border: '1px solid #fecaca',
            borderRadius: '8px',
            color: '#dc2626',
            fontSize: '13px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError('')}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#dc2626', padding: '2px' }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 覆盖大纲确认弹窗 */}
      {showOverwriteConfirm && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0,0,0,0.4)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
        >
          <div style={{ background: 'white', borderRadius: '12px', padding: '24px', width: '440px', maxWidth: '90vw' }}>
            <h3 style={{ fontSize: '16px', fontWeight: 600, marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertTriangle size={18} color="#d97706" /> 覆盖大纲确认
            </h3>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', lineHeight: 1.7, whiteSpace: 'pre-line', marginBottom: '16px' }}>
              {overwriteMsg}
            </p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => {
                  setShowOverwriteConfirm(false);
                  setPendingStructureType(null);
                }}
                style={{
                  padding: '6px 14px',
                  background: '#f1f5f9',
                  color: '#64748b',
                  border: '1px solid var(--color-border)',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowOverwriteConfirm(false);
                  if (pendingStructureType) {
                    const structureType = pendingStructureType;
                    setPendingStructureType(null);
                    void doApplyStructureTemplate(structureType, 'replace');
                  } else {
                    void doGenerateOutline();
                  }
                }}
                style={{
                  padding: '6px 14px',
                  background: '#dc2626',
                  color: 'white',
                  border: 'none',
                  borderRadius: '6px',
                  cursor: 'pointer',
                  fontSize: '13px',
                }}
              >
                确认覆盖并{pendingStructureType ? '替换大纲' : '重新生成'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        @keyframes blink {
          0%, 50% { opacity: 1; }
          51%, 100% { opacity: 0; }
        }
        .animate-spin {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
