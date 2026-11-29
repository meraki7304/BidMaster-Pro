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
  History,
  RotateCcw,
  Wand2,
  Workflow,
  Lock,
} from 'lucide-react';
import {
  generateApi,
  projectApi,
  aiImageApi,
  getApiErrorMessage,
  type OutlineNode,
  type OutlineCoverageSummary,
  type GateInfo,
  type ChapterInfo,
  type ChapterHints,
  type RevisionHistoryItem,
  type ChapterVersionItem,
  type ChapterExpandData,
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

function formatSnapshotTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.replace('T', ' ').slice(0, 19);
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function getVersionSourceMeta(source: string): { label: string; badgeClass: string } {
  switch (source) {
    case 'ai_rewrite':
      return { label: '按建议重写前备份', badgeClass: 'bm-badge-primary' };
    case 'ai_generate':
      return { label: '重新生成前备份', badgeClass: 'bm-badge-neutral' };
    case 'manual_edit':
      return { label: '手动修改前版本', badgeClass: 'bm-badge-warning' };
    case 'rollback_backup':
      return { label: '回退前自动备份', badgeClass: 'bm-badge-success' };
    default:
      return { label: source || '历史快照', badgeClass: 'bm-badge-neutral' };
  }
}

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
    <div style={{ position: 'relative', marginTop: '8px' }}>
      <button
        type="button"
        onClick={handleCopy}
        className={`bm-btn bm-btn-sm ${copied ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          zIndex: 1,
          height: '26px',
          padding: '0 8px',
          fontSize: '11.5px',
          color: copied ? 'var(--color-success)' : undefined,
          borderColor: copied ? 'var(--color-success-border)' : undefined,
          background: copied ? 'var(--color-success-light)' : undefined,
        }}
      >
        {copied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
        {copied ? '已复制' : '复制'}
      </button>
      <pre
        style={{
          background: 'var(--color-surface-subtle)',
          border: '1px solid var(--color-border)',
          padding: '12px 72px 12px 12px',
          borderRadius: '8px',
          fontSize: '12px',
          lineHeight: 1.55,
          fontFamily: 'var(--font-mono)',
          color: 'var(--color-text-body)',
          overflow: 'auto',
          maxHeight: maxheight,
          margin: 0,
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

  const rateAccent =
    coverageRateNum >= 90
      ? 'bm-kpi-accent-success'
      : coverageRateNum >= 70
      ? 'bm-kpi-accent-warning'
      : 'bm-kpi-accent-danger';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* 顶部纯白人因 KPI 指标卡 */}
      <div className="bm-kpi-grid">
        <div className={`bm-kpi-card ${rateAccent}`}>
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">大纲评分覆盖率</span>
            <span
              className={`bm-badge ${
                coverageRateNum >= 90
                  ? 'bm-badge-success'
                  : coverageRateNum >= 70
                  ? 'bm-badge-warning'
                  : 'bm-badge-danger'
              }`}
              style={{ height: '20px', fontSize: '11px' }}
            >
              {coverageRateNum >= 90 ? '良好' : coverageRateNum >= 70 ? '待补齐' : '漏分风险'}
            </span>
          </div>
          <div className="bm-kpi-value" style={{ color: rateColor }}>
            {String(cData.coverage_rate ?? '0').replace('%', '')}%
          </div>
          <div
            style={{
              height: '5px',
              background: 'var(--color-surface-muted)',
              borderRadius: '999px',
              overflow: 'hidden',
              marginTop: '2px',
            }}
          >
            <div
              style={{
                width: `${Math.min(100, Math.max(0, coverageRateNum))}%`,
                height: '100%',
                background: rateColor,
                borderRadius: '999px',
                transition: 'width 0.35s ease',
              }}
            />
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-primary">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">已承接分值 / 总分值</span>
          </div>
          <div className="bm-kpi-value" style={{ color: 'var(--color-text)' }}>
            {coveredScore}
            <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-secondary)', marginLeft: '4px' }}>
              / {totalScore}
            </span>
          </div>
          <div
            className="bm-kpi-meta"
            style={{
              color: missingScore > 0 ? 'var(--color-danger)' : 'var(--color-success)',
              fontWeight: 500,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {missingScore > 0 ? `缺漏风险分：${missingScore} 分` : '全部分值已承接'}
          </div>
        </div>

        <div className="bm-kpi-card bm-kpi-accent-success">
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">已覆盖评分项</span>
          </div>
          <div className="bm-kpi-value" style={{ color: 'var(--color-success)' }}>
            {coveredItemsCount}
            <span style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text-secondary)', marginLeft: '4px' }}>
              / {totalItemsCount}
            </span>
          </div>
          <div className="bm-kpi-meta">已在大纲中找到对应承接章节</div>
        </div>

        <div className={`bm-kpi-card ${uncoveredItemsCount > 0 ? 'bm-kpi-accent-danger' : 'bm-kpi-accent-neutral'}`}>
          <div className="bm-kpi-head">
            <span className="bm-kpi-label">未覆盖（漏分预警）</span>
          </div>
          <div
            className="bm-kpi-value"
            style={{ color: uncoveredItemsCount > 0 ? 'var(--color-danger)' : 'var(--color-success)' }}
          >
            {uncoveredItemsCount}
          </div>
          <div className="bm-kpi-meta">
            {uncoveredItemsCount > 0 ? '建议一键补齐至大纲避免漏分' : '全部评分细则均已覆盖'}
          </div>
        </div>
      </div>

      {/* 实时补齐反馈条 */}
      {feedbackMsg && (
        <div className="bm-callout bm-callout-success" style={{ alignItems: 'center', padding: '9px 14px' }}>
          <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
          <span>{feedbackMsg}</span>
        </div>
      )}

      {/* 筛选栏 + 一键补齐按钮 */}
      <div className="bm-toolbar">
        <div className="bm-segmented" role="tablist" aria-label="评分覆盖筛选">
          {(
            [
              { key: 'all' as const, label: '全部', count: allRows.length },
              { key: 'uncovered' as const, label: '未覆盖·预警', count: uncoveredRows.length },
              { key: 'covered' as const, label: '已覆盖', count: coveredRows.length },
            ]
          ).map((btn) => (
            <button
              key={btn.key}
              type="button"
              role="tab"
              aria-selected={filter === btn.key}
              onClick={() => setFilter(btn.key)}
              className={`bm-segmented-item ${filter === btn.key ? 'is-active' : ''}`}
            >
              <span>{btn.label}</span>
              <span
                className="bm-tab-count"
                style={
                  btn.key === 'uncovered' && btn.count > 0 && filter !== 'uncovered'
                    ? { background: 'var(--color-danger-light)', color: 'var(--color-danger)' }
                    : undefined
                }
              >
                {btn.count}
              </span>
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
            className={`bm-btn bm-btn-sm ${
              pendingToAdd.length === 0 ? 'bm-btn-secondary' : 'bm-btn-primary'
            }`}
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
        <div className="bm-table-wrap">
          <table className="bm-table">
            <thead>
              <tr>
                <th style={{ width: '92px' }}>状态</th>
                <th style={{ width: '88px' }}>类别</th>
                <th style={{ width: '170px' }}>评分项名称</th>
                <th style={{ width: '74px' }}>分值</th>
                <th>评分标准要求</th>
                <th style={{ width: '220px' }}>对应大纲章节 / 建议补充章节</th>
                <th style={{ width: '124px', textAlign: 'center' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((row) => {
                const targetTitle = (row.suggested_section || row.score_item).trim();
                const alreadyInOutline = !row.covered && existingTitles.has(targetTitle.toLowerCase());

                return (
                  <tr
                    key={row.key}
                    style={row.covered ? undefined : { background: '#fffafa' }}
                  >
                    <td style={{ verticalAlign: 'top' }}>
                      {row.covered ? (
                        <span className="bm-badge bm-badge-success">
                          <CheckCircle2 size={11} /> 已覆盖
                        </span>
                      ) : (
                        <span className="bm-badge bm-badge-danger">
                          <AlertTriangle size={11} /> 未覆盖
                        </span>
                      )}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      {row.category ? (
                        <span className="bm-badge bm-badge-neutral">{row.category}</span>
                      ) : (
                        <span style={{ color: 'var(--color-text-muted)' }}>-</span>
                      )}
                    </td>
                    <td style={{ fontWeight: 600, color: 'var(--color-text)', lineHeight: 1.5, verticalAlign: 'top' }}>
                      {row.score_item}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {row.score === '-' ? '-' : `${row.score}分`}
                      </span>
                    </td>
                    <td style={{ color: 'var(--color-text-secondary)', lineHeight: 1.55, verticalAlign: 'top', fontSize: '12.5px' }}>
                      {row.criteria || <span style={{ color: 'var(--color-text-muted)' }}>-</span>}
                    </td>
                    <td style={{ verticalAlign: 'top', lineHeight: 1.5 }}>
                      {row.covered ? (
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 9px',
                            borderRadius: '6px',
                            background: 'var(--color-surface-subtle)',
                            color: 'var(--color-text)',
                            border: '1px solid var(--color-border)',
                            fontSize: '12px',
                            fontWeight: 500,
                          }}
                        >
                          {row.matched_section || '已匹配大纲章节'}
                        </span>
                      ) : (
                        <div>
                          <div style={{ color: 'var(--color-warning-hover)', fontWeight: 600, fontSize: '12.5px' }}>
                            建议章节：{targetTitle}
                          </div>
                          {row.suggestion && (
                            <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '3px' }}>
                              {row.suggestion}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ verticalAlign: 'top', textAlign: 'center' }}>
                      {row.covered ? (
                        <span style={{ fontSize: '12px', color: 'var(--color-success)', fontWeight: 500 }}>已覆盖</span>
                      ) : alreadyInOutline ? (
                        <span className="bm-badge bm-badge-success">
                          <Check size={11} /> 已在大纲中
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={syncing || !targetTitle}
                          onClick={() => void onAddSectionToOutline(targetTitle, row.score_item)}
                          className="bm-btn bm-btn-soft bm-btn-sm"
                          style={{ height: '28px', padding: '0 9px' }}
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
          className="bm-empty"
          style={{
            background: 'var(--color-surface-subtle)',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            padding: '28px 20px',
          }}
        >
          <span style={{ fontSize: '13px' }}>
            {filter === 'uncovered' ? '当前大纲已覆盖全部评分项，暂无漏分风险。' : '当前筛选条件下无数据'}
          </span>
        </div>
      )}

      <details>
        <summary
          style={{
            fontSize: '12px',
            color: 'var(--color-text-secondary)',
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          查看覆盖诊断原始 JSON
        </summary>
        <CopyableJson data={scoreCoverage} maxheight="220px" />
      </details>
    </div>
  );
}

export default function GeneratePage() {
  const navigate = useNavigate();
  const { currentProjectId, refreshProjects } = useAppStore();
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
  const [activeToolDrawer, setActiveToolDrawer] = useState<
    'none' | 'hints' | 'supplement' | 'revision' | 'expand' | 'illustration'
  >('none');
  // AI 扩写 / 润色 / 精简 / 量化
  const [expandMode, setExpandMode] = useState<'expand' | 'polish' | 'condense' | 'quantify'>('expand');
  const [expandInstruction, setExpandInstruction] = useState('');
  const [expandTargetWords, setExpandTargetWords] = useState('');
  const [expandLoading, setExpandLoading] = useState(false);
  const [expandApplying, setExpandApplying] = useState(false);
  const [expandPreview, setExpandPreview] = useState<ChapterExpandData | null>(null);
  const [expandSelectionRange, setExpandSelectionRange] = useState<{ start: number; end: number } | null>(null);
  const [chapterLint, setChapterLint] = useState<Record<string, unknown> | null>(null);

  // 一键智能流水线（含人工审核闸门）
  const [showPipelinePanel, setShowPipelinePanel] = useState(false);
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineSkipGates, setPipelineSkipGates] = useState(false);
  const [pipelineProgress, setPipelineProgress] = useState<{ progress: number; message: string; status: string } | null>(null);
  const [pipelineGates, setPipelineGates] = useState<GateInfo[]>([]);
  const [pipelineGateNotes, setPipelineGateNotes] = useState<Record<string, string>>({});
  const [pipelineResumeStage, setPipelineResumeStage] = useState<string | null>(null);
  const [pipelineMsg, setPipelineMsg] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const pipelineRunTokenRef = useRef(0);
  const [contentDirty, setContentDirty] = useState(false);
  const [supplementDirty, setSupplementDirty] = useState(false);
  const [manualEditMode, setManualEditMode] = useState(false);
  const [chapterSaving, setChapterSaving] = useState(false);
  const [supplementSaving, setSupplementSaving] = useState(false);
  const [chapterSaveMsg, setChapterSaveMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [revisionInstruction, setRevisionInstruction] = useState<string>('');
  const [revisionHistory, setRevisionHistory] = useState<RevisionHistoryItem[]>([]);
  const [chapterVersions, setChapterVersions] = useState<ChapterVersionItem[]>([]);
  const [applyRevisionHistory, setApplyRevisionHistory] = useState<boolean>(true);
  const [showVersionDrawer, setShowVersionDrawer] = useState<boolean>(false);
  const [previewVersionId, setPreviewVersionId] = useState<string | null>(null);
  const [restoringVersionId, setRestoringVersionId] = useState<string | null>(null);
  const [revisionBusy, setRevisionBusy] = useState<boolean>(false);
  const [contentCopied, setContentCopied] = useState(false);

  // Streaming & Batch Generation (POST SSE + AbortController)
  const [isStreaming, setIsStreaming] = useState(false);
  const isStreamingRef = useRef(false);
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const selectedChapterIdRef = useRef(selectedChapterId);
  selectedChapterIdRef.current = selectedChapterId;
  const streamAbortRef = useRef<AbortController | null>(null);
  const chapterLoadSeqRef = useRef(0);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ index: number; total: number; title: string } | null>(null);
  const batchAbortRef = useRef(false);
  const manualEditorRef = useRef<HTMLTextAreaElement | null>(null);

  // AI Illustration Controls (collapsible inside Tab 2)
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

  // C4 大纲根节点 coverage（未映射评分项 / ★条款 / 缺失格式锚点）
  const outlineRootCoverage = useMemo<OutlineCoverageSummary | null>(() => {
    if (!outlineResult || typeof outlineResult !== 'object') return null;
    const root = outlineResult as Record<string, unknown>;
    const innerOutline =
      root.outline && typeof root.outline === 'object' && !Array.isArray(root.outline)
        ? (root.outline as Record<string, unknown>)
        : root;
    const cov =
      innerOutline.coverage && typeof innerOutline.coverage === 'object'
        ? (innerOutline.coverage as OutlineCoverageSummary)
        : root.coverage && typeof root.coverage === 'object'
          ? (root.coverage as OutlineCoverageSummary)
          : null;
    if (!cov) return null;
    const hasAny =
      (Array.isArray(cov.unmapped_sp) && cov.unmapped_sp.length > 0) ||
      (Array.isArray(cov.unmapped_req) && cov.unmapped_req.length > 0) ||
      (Array.isArray(cov.format_missing) && cov.format_missing.length > 0);
    return hasAny ? cov : null;
  }, [outlineResult]);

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
      pipelineRunTokenRef.current += 1;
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

  const loadPipelineGates = useCallback(async (projectId: string) => {
    if (!projectId) return;
    try {
      const res = await generateApi.getPipelineGates(projectId);
      const rawGates = res.data?.gates;
      if (Array.isArray(rawGates)) {
        setPipelineGates(rawGates);
      }
    } catch {
      // 若流水线闸门尚未初始化则回退项目闸门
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
      if (list.length === 0) {
        setActiveSection((prev) => (prev === 'generate' ? 'outline' : prev));
      }
      void refreshProjects().catch(() => undefined);
    } catch (e) {
      console.error('加载章节列表失败', e);
    }
  }, [refreshProjects]);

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
    pipelineRunTokenRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    isStreamingRef.current = false;
    batchAbortRef.current = true;
    setIsStreaming(false);
    setBatchRunning(false);
    setBatchProgress(null);
    setPipelineRunning(false);
    setPipelineResumeStage(null);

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
    setActiveToolDrawer('none');
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setRevisionInstruction('');
    setRevisionHistory([]);
    setChapterVersions([]);
    setApplyRevisionHistory(true);
    setShowVersionDrawer(false);
    setPreviewVersionId(null);
    setRestoringVersionId(null);
    setChapterSaveMsg(null);
    setGates([]);
    setPipelineGates([]);
    setPipelineProgress(null);
    setPipelineMsg(null);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setChapterLint(null);

    if (selectedProjectId) {
      void loadGates(selectedProjectId);
      void loadPipelineGates(selectedProjectId);
      void loadChapters(selectedProjectId);
      void loadOutline(selectedProjectId);
    }
  }, [selectedProjectId, loadGates, loadPipelineGates, loadChapters, loadOutline]);

  // 选中章节即自动加载正文、补充说明、多轮修改记忆、历史版本及关联招标要点（彻底取消手动「查看已生成」按钮）
  useEffect(() => {
    if (!selectedProjectId || !selectedChapterId) {
      setStreamContent('');
      setChapterSupplement('');
      setChapterHints(null);
      setChapterHasIllustration(false);
      setRevisionHistory([]);
      setChapterVersions([]);
      setShowVersionDrawer(false);
      setPreviewVersionId(null);
      setRestoringVersionId(null);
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
    setRevisionHistory([]);
    setChapterVersions([]);
    setApplyRevisionHistory(true);
    setShowVersionDrawer(false);
    setPreviewVersionId(null);
    setRestoringVersionId(null);
    setContentDirty(false);
    setSupplementDirty(false);
    setManualEditMode(false);
    setChapterSaveMsg(null);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setChapterLint(null);
    setActiveToolDrawer((prev) => (prev === 'hints' ? 'none' : prev));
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
        setRevisionHistory(Array.isArray(ch?.revision_history) ? ch.revision_history : []);
        setChapterVersions(Array.isArray(ch?.versions) ? ch.versions : []);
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
      const res = await generateApi.saveChapterContent(selectedProjectId, selectedChapterId, {
        supplement: chapterSupplement,
      });
      const savedCh = res.data?.chapter;
      if (Array.isArray(savedCh?.versions)) {
        setChapterVersions(savedCh.versions);
      }
      if (Array.isArray(savedCh?.revision_history)) {
        setRevisionHistory(savedCh.revision_history);
      }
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
      const res = await generateApi.saveChapterContent(selectedProjectId, selectedChapterId, {
        content: streamContent,
        supplement: chapterSupplement,
      });
      const savedCh = res.data?.chapter;
      if (Array.isArray(savedCh?.versions)) {
        setChapterVersions(savedCh.versions);
      }
      if (Array.isArray(savedCh?.revision_history)) {
        setRevisionHistory(savedCh.revision_history);
      }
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

  // 删除单条历史修改建议记忆
  const handleDeleteRevision = async (revisionId: string) => {
    if (!selectedProjectId || !selectedChapterId || isStreaming || revisionBusy) return;
    setRevisionBusy(true);
    setError('');
    try {
      const res = await generateApi.deleteChapterRevision(
        selectedProjectId,
        selectedChapterId,
        revisionId,
      );
      setRevisionHistory(Array.isArray(res.data?.revision_history) ? res.data.revision_history : []);
      await loadChapters(selectedProjectId);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '删除历史修改建议失败'));
    } finally {
      setRevisionBusy(false);
    }
  };

  // 清空本章全部历史修改建议记忆
  const handleClearRevisions = async () => {
    if (!selectedProjectId || !selectedChapterId || isStreaming || revisionBusy) return;
    setRevisionBusy(true);
    setError('');
    try {
      const res = await generateApi.clearChapterRevisions(selectedProjectId, selectedChapterId);
      setRevisionHistory(Array.isArray(res.data?.revision_history) ? res.data.revision_history : []);
      await loadChapters(selectedProjectId);
      setChapterSaveMsg({
        type: 'success',
        text: '已清空本章多轮修改建议记忆',
      });
      setTimeout(() => setChapterSaveMsg(null), 3500);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '清空历史修改建议失败'));
    } finally {
      setRevisionBusy(false);
    }
  };

  // 一键回退至所选历史版本快照
  const handleRestoreVersion = async (versionId: string) => {
    if (!selectedProjectId || !selectedChapterId || isStreaming || batchRunning || restoringVersionId) return;
    setRestoringVersionId(versionId);
    setError('');
    try {
      const res = await generateApi.restoreChapterVersion(
        selectedProjectId,
        selectedChapterId,
        versionId,
      );
      const ch = res.data?.chapter;
      if (ch) {
        setStreamContent(ch.content || '');
        setChapterVersions(Array.isArray(ch.versions) ? ch.versions : []);
        if (Array.isArray(ch.revision_history)) {
          setRevisionHistory(ch.revision_history);
        }
        if (ch.has_illustration !== undefined) {
          setChapterHasIllustration(Boolean(ch.has_illustration));
        }
      }
      setContentDirty(false);
      setPreviewVersionId(null);
      await loadChapters(selectedProjectId);
      setChapterSaveMsg({
        type: 'success',
        text: '已回退至所选历史版本（回退前的正文也已自动备份，可随时切回）',
      });
      setTimeout(() => setChapterSaveMsg(null), 5000);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '回退历史版本失败'));
    } finally {
      setRestoringVersionId(null);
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
        applyRevisionHistory?: boolean;
        currentContent?: string;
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
      setShowVersionDrawer(false);
      setPreviewVersionId(null);
      setChapterSaveMsg(null);
      setExpandPreview(null);
      setExpandSelectionRange(null);
      setChapterLint(null);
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
          apply_revision_history: options.applyRevisionHistory ?? true,
          ...(options.currentContent !== undefined ? { current_content: options.currentContent } : {}),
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
            if (meta.lint && typeof meta.lint === 'object') {
              setChapterLint(meta.lint);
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
        // 静默同步最新多轮建议记忆与版本快照，避免重设 streamContent 引发闪烁
        if (
          !isStreamingRef.current &&
          selectedProjectIdRef.current === projectId &&
          selectedChapterIdRef.current === chapterId
        ) {
          try {
            const detailRes = await generateApi.getChapterContent(projectId, chapterId);
            if (
              !isStreamingRef.current &&
              selectedProjectIdRef.current === projectId &&
              selectedChapterIdRef.current === chapterId
            ) {
              const ch = detailRes.data?.chapter;
              if (ch) {
                setRevisionHistory(Array.isArray(ch.revision_history) ? ch.revision_history : []);
                setChapterVersions(Array.isArray(ch.versions) ? ch.versions : []);
                if (ch.has_illustration !== undefined) {
                  setChapterHasIllustration(Boolean(ch.has_illustration));
                }
              }
            }
          } catch {
            // 静默同步失败不影响已生成的正文
          }
        }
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
    const trimmedRevision = opts?.revisionInstruction?.trim() || '';
    const unsavedDraft =
      contentDirty && streamContent.trim() ? streamContent : undefined;
    const ok = await runStreamOnce(chapterId, {
      mode: genMode,
      supplement: chapterSupplement,
      revisionInstruction: trimmedRevision || undefined,
      useExistingContent: opts?.useExistingContent,
      applyRevisionHistory,
      currentContent: unsavedDraft,
    });
    if (ok) {
      if (trimmedRevision) {
        setRevisionInstruction('');
      }
      setChapterSaveMsg({
        type: 'success',
        text: trimmedRevision
          ? '已按修改建议重新生成本章正文并自动保存，本轮建议已记入多轮上下文记忆'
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
    const hasChildren = Boolean(node.children && node.children.length > 0);

    // 合并节点自带 score_mapping（兼容 string 与 C4 {sp_id, score} 对象）与实时覆盖诊断返回的对应评分项名称
    const coverageMatched = sectionScoreMap.get(node.title.trim().toLowerCase()) || [];
    const nodeScoreLabels = (node.score_mapping || [])
      .map((item) =>
        typeof item === 'string'
          ? item
          : item && typeof item === 'object'
            ? `${item.sp_id}${item.score !== undefined ? `(${item.score}分)` : ''}`
            : '',
      )
      .filter(Boolean);
    const mergedScores = Array.from(new Set([...nodeScoreLabels, ...coverageMatched]));

    return (
      <div key={node.id}>
        <div
          className={`bm-outline-row${isEditing ? ' is-editing' : ''}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            minHeight: '36px',
            padding: '5px 10px',
            borderRadius: '7px',
            fontSize: depth === 0 ? '13.5px' : '13px',
          }}
        >
          <GripVertical
            size={14}
            color="var(--color-text-muted)"
            style={{ flexShrink: 0, opacity: 0.7 }}
          />

          {hasChildren ? (
            <ChevronDown size={14} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} />
          ) : (
            <ChevronRight size={14} color="var(--color-border-strong)" style={{ flexShrink: 0 }} />
          )}

          {isEditing ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1 }}>
              <input
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveEdit(node.id);
                  if (e.key === 'Escape') handleCancelEdit();
                }}
                className="bm-input bm-input-sm"
                style={{ flex: 1, height: '28px' }}
                autoFocus
              />
              <button
                type="button"
                onClick={() => handleSaveEdit(node.id)}
                className="bm-btn bm-btn-primary bm-btn-sm bm-btn-icon"
                style={{ width: '28px', height: '28px' }}
                title="确认修改"
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                onClick={handleCancelEdit}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                style={{ width: '28px', height: '28px' }}
                title="取消"
              >
                <X size={13} />
              </button>
            </div>
          ) : (
            <>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontWeight: depth === 0 ? 600 : depth === 1 ? 500 : 400,
                  color: depth === 0 ? 'var(--color-text)' : 'var(--color-text-body)',
                  lineHeight: 1.45,
                }}
              >
                {node.title}
              </span>

              {mergedScores.length > 0 && (
                <span
                  className="bm-badge bm-badge-success"
                  title={`关联评分项：${mergedScores.join('、')}`}
                  style={{
                    maxWidth: '260px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    height: '22px',
                    fontSize: '11.5px',
                  }}
                >
                  <Target size={11} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {mergedScores[0]}
                    {mergedScores.length > 1 ? ` 等${mergedScores.length}项` : ''}
                  </span>
                </span>
              )}

              {node.page_target && (
                <span
                  className="bm-badge bm-badge-neutral"
                  style={{
                    height: '22px',
                    fontSize: '11.5px',
                    fontVariantNumeric: 'tabular-nums',
                    flexShrink: 0,
                  }}
                >
                  ~{node.page_target}页
                </span>
              )}

              <div className="bm-outline-actions">
                <button
                  type="button"
                  onClick={() => {
                    setEditingNode(node.id);
                    setEditText(node.title);
                  }}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '26px', height: '26px' }}
                  title="重命名章节"
                >
                  <Edit3 size={13} />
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
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                  style={{ width: '26px', height: '26px' }}
                  title="添加子章节"
                >
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOutlineNodes((prev) => removeNode(prev, node.id));
                    setOutlineDirty(true);
                  }}
                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon bm-outline-delete-btn"
                  style={{ width: '26px', height: '26px' }}
                  title="删除章节"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </>
          )}
        </div>

        {hasChildren && (
          <div
            style={{
              marginLeft: '19px',
              paddingLeft: '12px',
              borderLeft: '1px solid var(--color-border)',
              marginTop: '2px',
              marginBottom: '4px',
            }}
          >
            {node.children!.map((child) => renderOutlineNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const scoringHintsCount = chapterHints?.scoring_points?.length || 0;
  const mandatoryHintsCount = chapterHints?.mandatory_params?.length || 0;
  const hasChapterHints = scoringHintsCount > 0 || mandatoryHintsCount > 0;
  const inferPipelineStartStage = useCallback(
    (gatesList: GateInfo[], resumeStage: string | null): string => {
      if (resumeStage) return resumeStage;
      const gateToNextStage: Array<[string, string]> = [
        ['interpret_review', 'outline'],
        ['outline_review', 'content'],
        ['content_review', 'check'],
        ['check_review', 'format'],
        ['format_review', 'final_check'],
        ['final_review', 'export'],
      ];
      let nextStage = 'interpret';
      for (const [gateName, afterStage] of gateToNextStage) {
        const g = gatesList.find((item) => item.stage === gateName);
        if (g && g.status === 'confirmed') {
          nextStage = afterStage;
        } else {
          break;
        }
      }
      return nextStage;
    },
    [],
  );

  const nextPipelineStartStage = useMemo(
    () => inferPipelineStartStage(pipelineGates.length > 0 ? pipelineGates : gates, pipelineResumeStage),
    [inferPipelineStartStage, pipelineGates, gates, pipelineResumeStage],
  );

  const handleStartPipeline = async (startStage?: string) => {
    if (!selectedProjectId || pipelineRunning) return;
    const runToken = ++pipelineRunTokenRef.current;
    const runProjectId = selectedProjectId;
    const effectiveStartStage = startStage || nextPipelineStartStage || 'interpret';

    setPipelineRunning(true);
    setPipelineMsg(null);
    setPipelineProgress({
      progress: 5,
      message: `正在从「${effectiveStartStage}」阶段启动智能流水线...`,
      status: 'running',
    });

    const toPct = (raw: unknown): number => {
      const n = Number(raw ?? 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
    };

    try {
      const startRes = await generateApi.startPipeline(runProjectId, {
        start_stage: effectiveStartStage,
        skip_gates: pipelineSkipGates,
      });
      if (pipelineRunTokenRef.current !== runToken) return;
      const taskId = startRes.data?.task_id;
      if (!taskId) {
        setPipelineMsg({ type: 'success', text: '流水线已执行完成' });
        await loadPipelineGates(runProjectId);
        if (pipelineRunTokenRef.current !== runToken) return;
        await loadOutline(runProjectId);
        if (pipelineRunTokenRef.current !== runToken) return;
        await loadChapters(runProjectId);
        return;
      }
      for (let i = 0; i < 240; i++) {
        if (pipelineRunTokenRef.current !== runToken) return;
        await new Promise((r) => setTimeout(r, 2500));
        if (pipelineRunTokenRef.current !== runToken) return;
        try {
          const stRes = await generateApi.getTaskStatus(taskId);
          if (pipelineRunTokenRef.current !== runToken) return;
          const t = stRes.data as {
            status?: string;
            progress?: number;
            progress_message?: string;
            error?: string;
            result?: Record<string, unknown>;
          };
          setPipelineProgress({
            progress: toPct(t.progress),
            message: String(t.progress_message || '智能流水线推进中...'),
            status: String(t.status || 'running'),
          });
          await loadPipelineGates(runProjectId);
          if (pipelineRunTokenRef.current !== runToken) return;

          if (t.status === 'completed') {
            const r = (t.result || {}) as Record<string, unknown>;
            const innerData = (r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : r);
            const stageResults = (innerData.stage_results && typeof innerData.stage_results === 'object'
              ? (innerData.stage_results as Record<string, Record<string, unknown>>)
              : {});
            const errorsArr = Array.isArray(innerData.errors)
              ? (innerData.errors as Array<Record<string, unknown>>)
              : [];

            let blockedStage: string | null = null;
            let blockedGateName = '';
            let blockedReason = '';
            for (const [stId, stResObj] of Object.entries(stageResults)) {
              if (stResObj && stResObj.gate_blocked) {
                blockedStage = stId;
                blockedGateName = String(stResObj.gate_name || stId);
                blockedReason = String(stResObj.error || stResObj.gate_reason || '');
                break;
              }
            }

            const firstErr = errorsArr[0];
            const firstErrStage = firstErr && typeof firstErr.stage === 'string' ? firstErr.stage : null;
            const firstErrMsg = firstErr && typeof firstErr.error === 'string' ? firstErr.error : '';
            const failed = r.success === false || Boolean(blockedStage) || errorsArr.length > 0;

            if (blockedStage) {
              setPipelineResumeStage(blockedStage);
              setPipelineMsg({
                type: 'info',
                text: blockedReason || `流水线已在「${blockedStage}」阶段暂停，等待人工审核闸门「${blockedGateName}」通过后点击「继续流水线」。`,
              });
            } else if (failed) {
              setPipelineResumeStage(firstErrStage);
              setPipelineMsg({
                type: 'error',
                text: firstErrMsg || String(r.error || '智能流水线未完全通过，请查看具体阶段报错后重试。'),
              });
            } else {
              setPipelineResumeStage(null);
              setPipelineMsg({
                type: 'success',
                text: '一键智能流水线执行完成！已同步刷新大纲、章节与闸门状态。',
              });
            }

            await loadOutline(runProjectId);
            if (pipelineRunTokenRef.current !== runToken) return;
            await loadChapters(runProjectId);
            if (pipelineRunTokenRef.current !== runToken) return;
            await loadGates(runProjectId);
            return;
          }
          if (t.status === 'failed' || t.status === 'cancelled') {
            setPipelineMsg({ type: 'error', text: t.error || '智能流水线执行失败' });
            return;
          }
        } catch {
          // 轮询瞬时错误忽略继续
        }
      }
      if (pipelineRunTokenRef.current === runToken) {
        setPipelineMsg({ type: 'info', text: '流水线仍在后台运行，可稍后点击刷新查看最新进度' });
      }
    } catch (e: unknown) {
      if (pipelineRunTokenRef.current === runToken) {
        setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '启动智能流水线失败') });
      }
    } finally {
      if (pipelineRunTokenRef.current === runToken) {
        setPipelineRunning(false);
      }
    }
  };

  const handleApprovePipelineGate = async (stage: string) => {
    if (!selectedProjectId) return;
    setPipelineMsg(null);
    try {
      await generateApi.approvePipelineGate(selectedProjectId, stage, pipelineGateNotes[stage] || '');
      await loadPipelineGates(selectedProjectId);
      await loadGates(selectedProjectId);
      setPipelineMsg({ type: 'success', text: `阶段闸门「${stage}」已批准通过，可点击「继续流水线」推进下一阶段` });
    } catch (e: unknown) {
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '审批闸门失败') });
    }
  };

  const handleResetPipelineGates = async (stage?: string) => {
    if (!selectedProjectId) return;
    setPipelineMsg(null);
    try {
      const stagesToReset = stage
        ? [stage]
        : (pipelineGates.length > 0 ? pipelineGates : gates)
            .filter((g) => g.status === 'confirmed')
            .map((g) => g.stage);
      if (stagesToReset.length === 0) {
        setPipelineMsg({ type: 'info', text: '当前所有闸门均处于待审核状态，无需重置' });
        return;
      }
      for (const st of stagesToReset) {
        await generateApi.resetPipelineGate(selectedProjectId, st);
      }
      setPipelineResumeStage(null);
      await loadPipelineGates(selectedProjectId);
      await loadGates(selectedProjectId);
      setPipelineMsg({
        type: 'info',
        text: stage ? `已重置闸门「${stage}」为待审核` : `已重置 ${stagesToReset.length} 个流水线人工审核闸门`,
      });
    } catch (e: unknown) {
      setPipelineMsg({ type: 'error', text: getApiErrorMessage(e, '重置闸门失败') });
    }
  };

  const handleRunChapterExpand = async (modeOverride?: 'expand' | 'polish' | 'condense' | 'quantify') => {
    if (!selectedProjectId || !selectedChapterId || !streamContent.trim() || expandLoading) return;
    const targetMode = modeOverride || expandMode;
    setExpandMode(targetMode);
    setExpandLoading(true);
    setExpandPreview(null);
    setExpandSelectionRange(null);
    setError('');
    try {
      let selectionText = '';
      let selRange: { start: number; end: number } | null = null;
      if (manualEditMode && manualEditorRef.current) {
        const el = manualEditorRef.current;
        if (el.selectionStart !== el.selectionEnd) {
          const rawSel = el.value.slice(el.selectionStart, el.selectionEnd);
          if (rawSel.trim()) {
            selectionText = rawSel;
            selRange = { start: el.selectionStart, end: el.selectionEnd };
          }
        }
      }
      const targetNum = parseInt(expandTargetWords, 10);
      const res = await generateApi.expandChapter(selectedProjectId, selectedChapterId, {
        mode: targetMode,
        ...(selectionText ? { selection: selectionText } : {}),
        ...(expandInstruction.trim() ? { instruction: expandInstruction.trim() } : {}),
        ...(Number.isFinite(targetNum) && targetNum > 0 ? { target_words: targetNum } : {}),
      });
      if (res.data?.success === false) {
        setError(res.data.error || 'AI 章节精修失败');
        return;
      }
      const unwrapped: ChapterExpandData | null =
        res.data?.data && typeof res.data.data === 'object'
          ? res.data.data
          : typeof res.data?.revised === 'string'
            ? {
                original: String(res.data.original ?? selectionText ?? streamContent),
                revised: res.data.revised,
                word_count: Number(res.data.word_count ?? res.data.revised.length),
                applied: res.data.applied,
              }
            : null;
      if (!unwrapped || typeof unwrapped.revised !== 'string') {
        setError('AI 精修返回结果为空，请重试');
        return;
      }
      setExpandSelectionRange(selRange);
      setExpandPreview({
        ...unwrapped,
        original: typeof unwrapped.original === 'string' ? unwrapped.original : (selectionText || streamContent),
      });
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, 'AI 章节精修失败'));
    } finally {
      setExpandLoading(false);
    }
  };

  const handleApplyExpandPreview = async () => {
    if (!selectedProjectId || !selectedChapterId || !expandPreview?.revised) return;
    setExpandApplying(true);
    setError('');
    try {
      const nextContent =
        expandSelectionRange &&
        expandSelectionRange.start >= 0 &&
        expandSelectionRange.end <= streamContent.length &&
        expandSelectionRange.start < expandSelectionRange.end
          ? streamContent.slice(0, expandSelectionRange.start) +
            expandPreview.revised +
            streamContent.slice(expandSelectionRange.end)
          : expandPreview.revised;
      setStreamContent(nextContent);
      const res = await generateApi.saveChapterContent(selectedProjectId, selectedChapterId, {
        content: nextContent,
        supplement: chapterSupplement,
      });
      const savedCh = res.data?.chapter;
      if (Array.isArray(savedCh?.versions)) {
        setChapterVersions(savedCh.versions);
      }
      if (Array.isArray(savedCh?.revision_history)) {
        setRevisionHistory(savedCh.revision_history);
      }
      setContentDirty(false);
      setExpandPreview(null);
      setExpandSelectionRange(null);
      setChapterSaveMsg({
        type: 'success',
        text: `已应用 AI 精修结果并自动保存版本快照（当前 ${nextContent.trim().length} 字）`,
      });
      await loadChapters(selectedProjectId);
      setTimeout(() => setChapterSaveMsg(null), 4500);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '应用精修结果并保存失败'));
    } finally {
      setExpandApplying(false);
    }
  };

  const pendingChaptersCount = chapters.filter((c) => c.status !== 'generated').length;
  const confirmedGatesCount = gates.filter((g) => g.status === 'confirmed').length;

  return (
    <div className="bm-page">
      <div style={{ marginBottom: '-16px' }}>
        <StepHeader
          step={2}
          title="投标生成"
          subtitle="编排大纲并诊断评分覆盖，随后逐章生成、补充与精修标书正文"
          color="#059669"
          nextPath="/export"
          nextLabel="下一步：标书导出"
        />
      </div>

      {!selectedProjectId && (
        <div className="bm-callout bm-callout-warning" style={{ alignItems: 'center' }}>
          <AlertTriangle size={16} style={{ flexShrink: 0 }} />
          <span>请先在最上方导航栏的「项目」下拉框中选择或新建一个投标项目，再编排标书大纲或生成章节正文。</span>
        </div>
      )}

      {/* 统一工作台阶段切换器 + 右侧次要「阶段闸门确认」 */}
      <div className="bm-toolbar">
        <div className="bm-segmented" role="tablist" aria-label="投标生成工作阶段">
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'outline'}
            onClick={() => setActiveSection('outline')}
            className={`bm-segmented-item ${activeSection === 'outline' ? 'is-active' : ''}`}
          >
            <ListTree size={14} />
            <span>① 大纲编排与评分覆盖</span>
            {liveCoverageRate !== null && (
              <span
                className="bm-tab-count"
                style={
                  activeSection !== 'outline'
                    ? liveCoverageRate >= 90
                      ? { background: 'var(--color-success-light)', color: 'var(--color-success)' }
                      : { background: 'var(--color-warning-light)', color: 'var(--color-warning-hover)' }
                    : undefined
                }
              >
                覆盖 {liveCoverageRate}%
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'generate'}
            disabled={chapters.length === 0 && activeSection !== 'generate'}
            onClick={() => {
              if (chapters.length > 0) setActiveSection('generate');
            }}
            title={
              chapters.length === 0
                ? '请先在「① 大纲编排与评分覆盖」中生成或保存标书大纲后解锁'
                : '进入章节正文生成与精修'
            }
            className={`bm-segmented-item ${activeSection === 'generate' ? 'is-active' : ''}`}
            style={{
              cursor: chapters.length === 0 && activeSection !== 'generate' ? 'not-allowed' : 'pointer',
              opacity: chapters.length === 0 && activeSection !== 'generate' ? 0.52 : 1,
            }}
          >
            {chapters.length === 0 && activeSection !== 'generate' ? <Lock size={13} /> : <PenTool size={14} />}
            <span>② 章节正文生成与精修</span>
            {chapters.length > 0 && (
              <span className="bm-tab-count">
                {completedChaptersCount}/{chapters.length} 章
              </span>
            )}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={() => {
              setShowPipelinePanel((prev) => !prev);
              if (selectedProjectId) void loadPipelineGates(selectedProjectId);
            }}
            disabled={!selectedProjectId}
            className={`bm-btn bm-btn-sm ${showPipelinePanel ? 'bm-btn-primary' : 'bm-btn-soft'}`}
          >
            <Workflow size={13} />
            <span>一键智能流水线</span>
            {pipelineRunning && <Loader2 size={12} className="animate-spin" />}
          </button>

          <button
            type="button"
            onClick={() => setActiveSection('gate')}
            className={`bm-btn bm-btn-sm ${
              activeSection === 'gate' ? 'bm-btn-soft' : 'bm-btn-secondary'
            }`}
          >
            <Shield size={13} />
            <span>阶段闸门确认</span>
            {gates.length > 0 && (
              <span
                className="bm-tab-count"
                style={
                  activeSection === 'gate'
                    ? { background: '#ffffff', color: 'var(--color-primary)' }
                    : undefined
                }
              >
                {confirmedGatesCount}/{gates.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* 一键智能流水线抽屉面板（解读→大纲→正文→审查 + 人工审核闸门） */}
      {showPipelinePanel && selectedProjectId && (
        <section
          aria-label="一键智能流水线"
          className="bm-card bm-card-pad"
          style={{ border: '1.5px solid var(--color-primary-border)', background: '#fbfdff' }}
        >
          <div className="bm-card-header" style={{ marginBottom: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <Workflow size={16} color="var(--color-primary)" />
                <span>一键智能流水线（含人工审核闸门）</span>
              </h3>
              <span className="bm-badge bm-badge-primary">解读 → 大纲 → 正文 → 审查</span>
            </div>
            <div className="bm-filter-bar">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12.5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={pipelineSkipGates}
                  onChange={(e) => setPipelineSkipGates(e.target.checked)}
                  style={{ accentColor: 'var(--color-primary)' }}
                />
                <span>跳过人工闸门全自动运行</span>
              </label>
              <button
                type="button"
                disabled={pipelineRunning}
                onClick={() => void handleStartPipeline()}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                {pipelineRunning ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                <span>
                  {pipelineRunning
                    ? '流水线运行中...'
                    : nextPipelineStartStage === 'interpret'
                      ? '启动智能流水线'
                      : `继续流水线（从 ${nextPipelineStartStage}）`}
                </span>
              </button>
              <button
                type="button"
                disabled={pipelineRunning}
                onClick={() => void handleResetPipelineGates()}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RotateCcw size={12} />
                <span>重置闸门</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPipelinePanel(false)}
                className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                title="收起流水线面板"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          {pipelineProgress && (
            <div style={{ marginBottom: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12.5px', marginBottom: '4px' }}>
                <span style={{ color: 'var(--color-text-body)', fontWeight: 500 }}>{pipelineProgress.message}</span>
                <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>{pipelineProgress.progress}%</span>
              </div>
              <div style={{ height: '6px', background: 'var(--color-surface-muted)', borderRadius: '999px', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${Math.min(100, Math.max(4, pipelineProgress.progress))}%`,
                    height: '100%',
                    background: 'var(--color-primary)',
                    transition: 'width 0.3s ease',
                  }}
                />
              </div>
            </div>
          )}

          {pipelineMsg && (
            <div
              className={`bm-callout ${
                pipelineMsg.type === 'success'
                  ? 'bm-callout-success'
                  : pipelineMsg.type === 'error'
                    ? 'bm-callout-danger'
                    : 'bm-callout-info'
              }`}
              style={{ marginBottom: '12px', padding: '9px 12px' }}
            >
              <span>{pipelineMsg.text}</span>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
            {(
              pipelineGates.length > 0
                ? pipelineGates
                : [
                    { stage: 'interpret', label: '1. 招标解读', status: 'pending' as const },
                    { stage: 'outline', label: '2. 大纲编排', status: 'pending' as const },
                    { stage: 'content', label: '3. 正文生成', status: 'pending' as const },
                    { stage: 'check', label: '4. 合规审查', status: 'pending' as const },
                  ]
            ).map((g) => {
              const isConfirmed = g.status === 'confirmed';
              return (
                <div
                  key={g.stage}
                  style={{
                    padding: '11px 13px',
                    borderRadius: '9px',
                    border: `1px solid ${isConfirmed ? 'var(--color-success-border)' : 'var(--color-border)'}`,
                    background: isConfirmed ? '#f7fdf9' : 'var(--color-surface)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                      {g.label || g.stage}
                    </span>
                    <span className={`bm-badge ${isConfirmed ? 'bm-badge-success' : 'bm-badge-warning'}`}>
                      {isConfirmed ? '已通过' : '待审核'}
                    </span>
                  </div>
                  {isConfirmed ? (
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        onClick={() => void handleResetPipelineGates(g.stage)}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                        style={{ height: '24px', fontSize: '11.5px' }}
                      >
                        <RotateCcw size={11} />
                        <span>重置</span>
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <input
                        type="text"
                        value={pipelineGateNotes[g.stage] || ''}
                        onChange={(e) => setPipelineGateNotes((prev) => ({ ...prev, [g.stage]: e.target.value }))}
                        placeholder="审核意见（可选）"
                        className="bm-input bm-input-sm"
                        style={{ flex: 1, height: '28px', fontSize: '12px' }}
                      />
                      <button
                        type="button"
                        onClick={() => void handleApprovePipelineGate(g.stage)}
                        className="bm-btn bm-btn-soft bm-btn-sm"
                        style={{ height: '28px', flexShrink: 0 }}
                      >
                        <Check size={12} />
                        <span>批准通过</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 1: ① 大纲编排与评分覆盖
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'outline' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
          {/* Card 1: 大纲编辑器 + 内置可折叠标准章节目录库 */}
          <div className="bm-card bm-card-pad">
            <div className="bm-card-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <h3 className="bm-section-title">
                  <ListTree size={16} color="var(--color-primary)" />
                  标书大纲编排
                </h3>
                {outlineNodes.length > 0 && (
                  <span
                    className="bm-badge bm-badge-neutral"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {outlineNodes.length} 个一级章 · 共 {countOutlineNodes(outlineNodes)} 节
                  </span>
                )}
                {outlineDirty && <span className="bm-badge bm-badge-warning">有未保存修改</span>}
              </div>

              {/* 严格单一主按钮层级：未修改时 AI 生成大纲为主按钮，有未保存修改时 保存大纲修改 升级为主按钮 */}
              <div className="bm-filter-bar">
                <select
                  value={outlineMode}
                  onChange={(e) => setOutlineMode(e.target.value)}
                  className="bm-select bm-select-sm"
                  style={{ width: 'auto', minWidth: '172px' }}
                >
                  <option value="aligned">对齐评分项模式（推荐）</option>
                  <option value="free">自由模式</option>
                </select>
                <button
                  type="button"
                  onClick={handleGenerateOutline}
                  disabled={loading || !selectedProjectId}
                  className={`bm-btn bm-btn-sm ${
                    outlineDirty ? 'bm-btn-secondary' : 'bm-btn-primary'
                  }`}
                >
                  {loading ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  {loading ? generatingProgress || '生成中...' : 'AI 生成大纲'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowTemplateDrawer((v) => !v)}
                  disabled={!selectedProjectId}
                  className={`bm-btn bm-btn-sm ${
                    showTemplateDrawer ? 'bm-btn-soft' : 'bm-btn-secondary'
                  }`}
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
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  <Plus size={13} /> 添加章节
                </button>
                <button
                  type="button"
                  onClick={handleSaveOutline}
                  disabled={outlineSaving || outlineNodes.length === 0 || !selectedProjectId}
                  title="保存编辑后的大纲并同步章节列表及评分覆盖诊断"
                  className={`bm-btn bm-btn-sm ${
                    outlineDirty ? 'bm-btn-primary' : 'bm-btn-secondary'
                  }`}
                >
                  {outlineSaving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                  {outlineSaving ? '保存中...' : outlineDirty ? '保存大纲修改' : '保存大纲'}
                </button>
              </div>
            </div>

            {outlineSaveMsg && (
              <div
                className={`bm-callout ${
                  outlineSaveMsg.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'
                }`}
                style={{ alignItems: 'center', padding: '9px 12px', marginBottom: '14px' }}
              >
                {outlineSaveMsg.type === 'success' ? (
                  <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                ) : (
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                )}
                <span>{outlineSaveMsg.text}</span>
              </div>
            )}

            {/* 可折叠「插入标准标书分册目录（原结构模板）」面板 */}
            {showTemplateDrawer && (
              <div
                style={{
                  marginBottom: '16px',
                  padding: '16px',
                  background: 'var(--color-surface-subtle)',
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '10px',
                    marginBottom: '12px',
                  }}
                >
                  <div>
                    <div
                      style={{
                        fontSize: '14px',
                        fontWeight: 600,
                        color: 'var(--color-text)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <Layers size={15} color="var(--color-primary)" />
                      插入标准标书分册目录（原结构模板）
                    </div>
                    <p
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        margin: '4px 0 0 0',
                        lineHeight: 1.55,
                      }}
                    >
                      用于快速补充投标函、资格审查材料清单、商务报价表、售后服务等通用标书章节骨架（Word 字体字号版式模板可在「标书导出」中选择）。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowTemplateDrawer(false)}
                    className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                    title="收起"
                  >
                    <X size={15} />
                  </button>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                    gap: '10px',
                  }}
                >
                  {STRUCTURE_TEMPLATES.map((tpl) => {
                    const isAppending = structureLoadingKey === `${tpl.key}:append`;
                    const isReplacing = structureLoadingKey === `${tpl.key}:replace`;
                    const busy = structureLoadingKey !== null;
                    return (
                      <div
                        key={tpl.key}
                        style={{
                          padding: '12px 14px',
                          background: 'var(--color-surface)',
                          border: '1px solid var(--color-border)',
                          borderRadius: '8px',
                          boxShadow: 'var(--shadow-xs)',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          gap: '10px',
                        }}
                      >
                        <div>
                          <div
                            style={{
                              fontWeight: 600,
                              fontSize: '13px',
                              color: 'var(--color-text)',
                              marginBottom: '3px',
                            }}
                          >
                            {tpl.label}
                          </div>
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              lineHeight: 1.45,
                            }}
                          >
                            {tpl.desc}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <button
                            type="button"
                            disabled={busy || !selectedProjectId}
                            onClick={() => void handleApplyStructureTemplate(tpl.key, 'append')}
                            className="bm-btn bm-btn-soft bm-btn-sm"
                            style={{ flex: 1, height: '28px', padding: '0 8px' }}
                          >
                            {isAppending ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Plus size={12} />
                            )}
                            {isAppending ? '追加中...' : '追加到大纲'}
                          </button>
                          <button
                            type="button"
                            disabled={busy || !selectedProjectId}
                            onClick={() => void handleApplyStructureTemplate(tpl.key, 'replace')}
                            className="bm-btn bm-btn-secondary bm-btn-sm"
                            style={{ height: '28px', padding: '0 8px' }}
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

            {/* 大纲 coverage 映射覆盖告警（未映射评分项 / ★条款 / 缺失格式锚点） */}
            {outlineRootCoverage && (
              <div
                className="bm-callout bm-callout-warning"
                style={{ marginBottom: '12px', flexDirection: 'column', gap: '6px' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, fontSize: '13px' }}>
                  <AlertTriangle size={15} />
                  <span>大纲映射覆盖提醒：存在尚未映射到章节的招标关键项</span>
                </div>
                {Array.isArray(outlineRootCoverage.unmapped_sp) && outlineRootCoverage.unmapped_sp.length > 0 && (
                  <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                    <strong>未映射评分项（{outlineRootCoverage.unmapped_sp.length}）：</strong>
                    {outlineRootCoverage.unmapped_sp
                      .slice(0, 6)
                      .map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>).item || (x as Record<string, unknown>).sp_id || JSON.stringify(x))))
                      .join('、')}
                  </div>
                )}
                {Array.isArray(outlineRootCoverage.unmapped_req) && outlineRootCoverage.unmapped_req.length > 0 && (
                  <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                    <strong>未映射 ★/强制条款（{outlineRootCoverage.unmapped_req.length}）：</strong>
                    {outlineRootCoverage.unmapped_req
                      .slice(0, 6)
                      .map((x) => (typeof x === 'string' ? x : String((x as Record<string, unknown>).clause_no || (x as Record<string, unknown>).req_id || JSON.stringify(x))))
                      .join('、')}
                  </div>
                )}
                {Array.isArray(outlineRootCoverage.format_missing) && outlineRootCoverage.format_missing.length > 0 && (
                  <div style={{ fontSize: '12.5px', lineHeight: 1.55 }}>
                    <strong>缺失投标文件组成锚点（{outlineRootCoverage.format_missing.length}）：</strong>
                    {outlineRootCoverage.format_missing
                      .slice(0, 6)
                      .map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))
                      .join('、')}
                  </div>
                )}
              </div>
            )}

            {/* 大纲树 */}
            {outlineNodes.length > 0 ? (
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                  padding: '8px',
                  maxHeight: '440px',
                  overflowY: 'auto',
                  background: 'var(--color-surface)',
                }}
              >
                {outlineNodes.map((node) => renderOutlineNode(node))}
              </div>
            ) : (
              <div
                className="bm-empty"
                style={{
                  background: 'var(--color-surface-subtle)',
                  borderRadius: '10px',
                  border: '1px dashed var(--color-border-strong)',
                  gap: '10px',
                }}
              >
                <ListTree size={28} color="var(--color-text-muted)" />
                <div style={{ fontSize: '13px', maxWidth: '520px', lineHeight: 1.6 }}>
                  {outlineResult
                    ? '大纲数据格式不匹配，请展开下方原始结果排查'
                    : '尚未创建标书大纲：点击「AI 生成大纲」按评分细则智能编排，或展开「标准章节目录库」快速插入常用分册'}
                </div>
                {!showTemplateDrawer && selectedProjectId && (
                  <button
                    type="button"
                    onClick={() => setShowTemplateDrawer(true)}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    <Layers size={13} />
                    展开标准章节目录库
                  </button>
                )}
              </div>
            )}

            {/* 底部快捷动作与折叠详情 */}
            <div className="bm-toolbar" style={{ marginTop: '14px' }}>
              <div style={{ display: 'flex', gap: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
                {outlineBasis && (
                  <details>
                    <summary
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-primary)',
                        cursor: 'pointer',
                        userSelect: 'none',
                        fontWeight: 500,
                      }}
                    >
                      查看生成依据（{outlineBasis.mode === 'aligned' ? '对齐评分项模式' : '自由模式'} · 匹配{' '}
                      {outlineBasis.matchedCount} 项）
                    </summary>
                    <div
                      style={{
                        marginTop: '8px',
                        padding: '12px',
                        background: 'var(--color-surface-subtle)',
                        borderRadius: '8px',
                        border: '1px solid var(--color-border)',
                        maxWidth: '720px',
                      }}
                    >
                      {outlineBasis.scoringItems.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                          {outlineBasis.scoringItems.map((item, idx) => (
                            <div
                              key={idx}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                fontSize: '12px',
                                padding: '5px 10px',
                                background: 'var(--color-surface)',
                                borderRadius: '6px',
                                border: '1px solid var(--color-border)',
                              }}
                            >
                              <span
                                style={{
                                  color: 'var(--color-success)',
                                  fontWeight: 600,
                                  minWidth: '120px',
                                }}
                              >
                                {item.item}
                              </span>
                              <span style={{ color: 'var(--color-text-muted)' }}>→</span>
                              <span style={{ color: 'var(--color-text-body)' }}>{String(item.score)}</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                          自由模式或自定义大纲：未绑定初始评分映射，请结合下方「大纲评分项覆盖诊断」查漏补缺。
                        </div>
                      )}
                    </div>
                  </details>
                )}
                {outlineResult && (
                  <details>
                    <summary
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        cursor: 'pointer',
                        userSelect: 'none',
                      }}
                    >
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
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  大纲就绪，进入「② 章节正文生成与精修」 <ArrowRight size={13} />
                </button>
              )}
            </div>
          </div>

          {/* Card 2: 内置实时「大纲评分项覆盖诊断」 */}
          <div className="bm-card bm-card-pad">
            <div className="bm-card-header" style={{ alignItems: 'flex-start' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h3 className="bm-section-title">
                    <Target size={16} color="var(--color-success)" />
                    大纲评分项覆盖诊断
                  </h3>
                  {coverageStatus === 'loading' && (
                    <span
                      className="bm-section-meta"
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    >
                      <Loader2 size={12} className="animate-spin" /> 实时诊断中...
                    </span>
                  )}
                </div>
                <p
                  className="bm-section-meta"
                  style={{ margin: '4px 0 0 0', lineHeight: 1.5 }}
                >
                  对照「Step 1 招标解读」提取的评分细则，核验当前大纲是否逐项承接全部得分点，防止因漏写章节而丢分。
                </p>
              </div>
              <button
                type="button"
                onClick={() => void evaluateCoverage(selectedProjectId, outlineNodes, false, false)}
                disabled={coverageStatus === 'loading' || coverageSyncing || !selectedProjectId}
                className="bm-btn bm-btn-secondary bm-btn-sm"
              >
                <RefreshCw size={13} className={coverageStatus === 'loading' ? 'animate-spin' : ''} />
                重新诊断覆盖率
              </button>
            </div>

            {!selectedProjectId ? (
              <div
                className="bm-empty"
                style={{
                  background: 'var(--color-surface-subtle)',
                  borderRadius: '8px',
                  padding: '24px',
                }}
              >
                <span style={{ fontSize: '13px' }}>请先在顶部选择一个项目</span>
              </div>
            ) : coverageStatus === 'no_matrix' ? (
              <div
                className="bm-callout bm-callout-info"
                style={{
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 320px' }}>
                  <Info size={16} style={{ flexShrink: 0 }} />
                  <span>
                    {coverageInfoMsg ||
                      '当前项目暂未提取到评分细则：完成「Step 1 招标解读」后，系统将自动在此诊断大纲对各得分点的覆盖情况。'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => navigate('/interpret')}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  去「招标解读」提取评分细则 <ArrowRight size={12} />
                </button>
              </div>
            ) : coverageStatus === 'error' ? (
              <div className="bm-callout bm-callout-warning" style={{ alignItems: 'center' }}>
                <AlertTriangle size={15} style={{ flexShrink: 0 }} />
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
                className="bm-empty"
                style={{
                  background: 'var(--color-surface-subtle)',
                  borderRadius: '8px',
                  padding: '28px 20px',
                }}
              >
                <span style={{ fontSize: '13px' }}>
                  {coverageStatus === 'loading'
                    ? '正在对照招标评分细则诊断大纲覆盖率...'
                    : '加载、生成或保存大纲后将自动在此展示实时评分覆盖诊断'}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════
          Tab 2: ② 章节正文生成与精修（左右双栏 Master-Detail 工作台）
      ══════════════════════════════════════════════════════════════════ */}
      {activeSection === 'generate' && (
        <>
          {!selectedProjectId ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
              <BookOpen size={32} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
              <div style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
                请先在顶部选择一个项目，再进行章节正文生成与精修
              </div>
            </div>
          ) : chapters.length === 0 ? (
            <div className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
              <BookOpen size={34} color="var(--color-text-muted)" style={{ marginBottom: '12px' }} />
              <div
                style={{
                  fontSize: '15px',
                  fontWeight: 600,
                  color: 'var(--color-text)',
                  marginBottom: '6px',
                }}
              >
                当前项目还没有章节列表
              </div>
              <p
                style={{
                  fontSize: '13px',
                  color: 'var(--color-text-secondary)',
                  marginBottom: '18px',
                  maxWidth: '460px',
                  lineHeight: 1.6,
                }}
              >
                章节来自已保存的标书大纲。请先在「① 大纲编排与评分覆盖」中 AI 生成大纲或插入标准目录并保存。
              </p>
              <button
                type="button"
                onClick={() => setActiveSection('outline')}
                className="bm-btn bm-btn-primary"
              >
                前往「① 大纲编排与评分覆盖」 <ArrowRight size={14} />
              </button>
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '296px minmax(0, 1fr)',
                gap: '16px',
                alignItems: 'start',
              }}
            >
              {/* 左侧栏 (296px)：章节目录、生成模式与批量生成 */}
              <div
                className="bm-card"
                style={{
                  position: 'sticky',
                  top: '12px',
                  overflow: 'hidden',
                }}
              >
                {/* 进度概览 */}
                <div style={{ padding: '14px 16px 12px' }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: '8px',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '14px',
                        fontWeight: 600,
                        color: 'var(--color-text)',
                      }}
                    >
                      章节目录
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        fontVariantNumeric: 'tabular-nums',
                        color:
                          completedChaptersCount === chapters.length
                            ? 'var(--color-success)'
                            : 'var(--color-primary)',
                      }}
                    >
                      {completedChaptersCount}/{chapters.length} 章
                    </span>
                  </div>
                  <div
                    style={{
                      height: '5px',
                      background: 'var(--color-surface-muted)',
                      borderRadius: '999px',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${
                          chapters.length > 0
                            ? Math.round((completedChaptersCount / chapters.length) * 100)
                            : 0
                        }%`,
                        height: '100%',
                        background:
                          completedChaptersCount === chapters.length
                            ? 'var(--color-success)'
                            : 'var(--color-primary)',
                        borderRadius: '999px',
                        transition: 'width 0.3s ease',
                      }}
                    />
                  </div>
                  <div
                    style={{
                      fontSize: '12px',
                      color: 'var(--color-text-secondary)',
                      marginTop: '6px',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    累计正文约 {totalGeneratedWords.toLocaleString()} 字
                  </div>
                </div>

                {/* 批量生成工具区：模式选择 + 批量生成（次级于右侧单章主操作） */}
                <div
                  style={{
                    padding: '12px 14px',
                    background: 'var(--color-surface-subtle)',
                    borderTop: '1px solid var(--color-border)',
                    borderBottom: '1px solid var(--color-border)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  <div>
                    <label
                      htmlFor="bm-gen-mode-select"
                      style={{
                        display: 'block',
                        fontSize: '11.5px',
                        fontWeight: 500,
                        color: 'var(--color-text-secondary)',
                        marginBottom: '4px',
                      }}
                    >
                      AI 生成模式（单章与批量通用）
                    </label>
                    <select
                      id="bm-gen-mode-select"
                      value={genMode}
                      onChange={(e) => setGenMode(e.target.value)}
                      disabled={isStreaming || batchRunning}
                      className="bm-select bm-select-sm"
                    >
                      <option value="A">A模式（知识库+大纲）</option>
                      <option value="B">B模式（纯知识库）</option>
                      <option value="C">C模式（纯大纲）</option>
                      <option value="D">D模式（自由生成）</option>
                    </select>
                  </div>

                  {batchRunning ? (
                    <button
                      type="button"
                      onClick={handleStopStream}
                      className="bm-btn bm-btn-danger bm-btn-sm"
                      style={{ width: '100%' }}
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
                      className={`bm-btn bm-btn-sm ${
                        pendingChaptersCount > 0 ? 'bm-btn-soft' : 'bm-btn-secondary'
                      }`}
                      style={{ width: '100%' }}
                    >
                      <Play size={12} />
                      {pendingChaptersCount === 0
                        ? '全部章节已生成'
                        : `一键生成未完成章节 (${pendingChaptersCount})`}
                    </button>
                  )}
                </div>

                {/* 独立滚动章节目录列表 */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    padding: '8px',
                    maxHeight: 'calc(100vh - 340px)',
                    minHeight: '260px',
                    overflowY: 'auto',
                  }}
                >
                  {chapters.map((ch, idx) => {
                    const isActive = ch.id === selectedChapterId;
                    const isGenerated = ch.status === 'generated';
                    const isPartial = ch.status === 'partial';
                    const showSupplementTag =
                      Boolean(ch.has_supplement) || (isActive && Boolean(chapterSupplement.trim()));
                    const dotColor = isGenerated
                      ? 'var(--color-success)'
                      : isPartial
                      ? 'var(--color-warning)'
                      : 'var(--color-border-strong)';

                    return (
                      <button
                        key={ch.id}
                        type="button"
                        disabled={isStreaming || batchRunning}
                        onClick={() => setSelectedChapterId(ch.id)}
                        title={isStreaming || batchRunning ? '正在生成中，停止后可切换章节' : ch.title}
                        className={`bm-chapter-item${isActive ? ' is-active' : ''}`}
                        style={{
                          opacity: (isStreaming || batchRunning) && !isActive ? 0.6 : 1,
                          cursor: isStreaming || batchRunning ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                          <span
                            aria-hidden="true"
                            style={{
                              width: '7px',
                              height: '7px',
                              borderRadius: '50%',
                              background: dotColor,
                              marginTop: '6px',
                              flexShrink: 0,
                            }}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: '13px',
                                fontWeight: isActive ? 600 : 500,
                                color: isActive ? 'var(--color-primary-hover)' : 'var(--color-text)',
                                lineHeight: 1.4,
                                wordBreak: 'break-word',
                              }}
                            >
                              <span
                                style={{
                                  color: isActive ? 'var(--color-primary)' : 'var(--color-text-muted)',
                                  marginRight: '4px',
                                  fontVariantNumeric: 'tabular-nums',
                                }}
                              >
                                {idx + 1}.
                              </span>
                              {ch.title}
                            </div>

                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '6px',
                                marginTop: '4px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <span
                                style={{
                                  fontSize: '11.5px',
                                  fontVariantNumeric: 'tabular-nums',
                                  color: isGenerated
                                    ? 'var(--color-success)'
                                    : isPartial
                                    ? 'var(--color-warning-hover)'
                                    : 'var(--color-text-muted)',
                                  fontWeight: isGenerated || isPartial ? 500 : 400,
                                }}
                              >
                                {isGenerated
                                  ? `已生成 · ${(ch.word_count || 0).toLocaleString()} 字`
                                  : isPartial
                                  ? `草稿 · ${(ch.word_count || 0).toLocaleString()} 字`
                                  : '待生成'}
                              </span>
                              {(showSupplementTag || (ch.revision_count || 0) > 0) && (
                                <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                                  {showSupplementTag && (
                                    <span
                                      style={{
                                        fontSize: '11px',
                                        color: 'var(--color-primary)',
                                        background: 'var(--color-primary-light)',
                                        padding: '1px 6px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                      }}
                                    >
                                      含素材
                                    </span>
                                  )}
                                  {(ch.revision_count || 0) > 0 && (
                                    <span
                                      title={`本章已记录 ${ch.revision_count} 条多轮修改建议约束`}
                                      style={{
                                        fontSize: '11px',
                                        color: '#7c3aed',
                                        background: '#f5f3ff',
                                        border: '1px solid #ddd6fe',
                                        padding: '0 6px',
                                        borderRadius: '999px',
                                        fontWeight: 500,
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      已精修 {ch.revision_count} 轮
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 右侧栏 (1fr)：专注型章节创作与精修工作台 */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', minWidth: 0 }}>
                {/* 批量生成进行中提示条 */}
                {batchRunning && batchProgress && (
                  <div
                    className="bm-callout bm-callout-info"
                    style={{
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Loader2 size={14} className="animate-spin" style={{ flexShrink: 0 }} />
                      <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                        正在批量生成 第 {batchProgress.index}/{batchProgress.total} 章：
                        <strong>{batchProgress.title}</strong>
                      </span>
                    </div>
                    <span style={{ fontSize: '12px', opacity: 0.85 }}>
                      点击左侧停止可随时中止，已完成章节将自动保留
                    </span>
                  </div>
                )}

                {/* 一体化章节文档精修卡片 */}
                <div className="bm-card" style={{ overflow: 'hidden' }}>
                  {/* 1. 顶部清爽章节标题栏：仅放核心主操作（AI 撰写本章 + 保存修改） */}
                  <div
                    style={{
                      padding: '16px 20px',
                      borderBottom: '1px solid var(--color-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: '1 1 280px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <h3
                          style={{
                            fontSize: '16px',
                            fontWeight: 700,
                            margin: 0,
                            color: 'var(--color-text)',
                            lineHeight: 1.35,
                          }}
                        >
                          {selectedChapter ? selectedChapter.title : '请选择章节'}
                        </h3>
                        {selectedChapter && (
                          <span
                            className={`bm-badge ${
                              selectedChapter.status === 'generated'
                                ? 'bm-badge-success'
                                : selectedChapter.status === 'partial'
                                ? 'bm-badge-warning'
                                : 'bm-badge-neutral'
                            }`}
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            {selectedChapter.status === 'generated'
                              ? `已生成 · ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : selectedChapter.status === 'partial'
                              ? `草稿 · ${(selectedChapter.word_count || 0).toLocaleString()} 字`
                              : '待生成'}
                          </span>
                        )}
                        {chapterHasIllustration && (
                          <span className="bm-badge bm-badge-primary">
                            <ImageIcon size={11} /> 已绑定配图
                          </span>
                        )}
                        {contentDirty && !isStreaming && (
                          <span className="bm-badge bm-badge-warning">有未保存修改</span>
                        )}
                        {isStreaming && (
                          <span
                            className="bm-badge bm-badge-primary"
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            <Loader2 size={11} className="animate-spin" />
                            流式生成中（{streamContent.length.toLocaleString()} 字）
                          </span>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0, flexWrap: 'wrap' }}>
                      {!isStreaming && (streamContent || manualEditMode) && (
                        <button
                          type="button"
                          onClick={() => void handleSaveChapterContent()}
                          disabled={chapterSaving || !selectedChapterId}
                          className={`bm-btn bm-btn-sm ${
                            contentDirty ? 'bm-btn-soft' : 'bm-btn-secondary'
                          }`}
                        >
                          {chapterSaving ? (
                            <Loader2 size={13} className="animate-spin" />
                          ) : (
                            <Save size={13} />
                          )}
                          {chapterSaving ? '保存中...' : contentDirty ? '保存正文修改' : '保存修改'}
                        </button>
                      )}

                      {isStreaming ? (
                        <button
                          type="button"
                          onClick={handleStopStream}
                          className="bm-btn bm-btn-danger bm-btn-sm"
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
                          className="bm-btn bm-btn-primary bm-btn-sm"
                        >
                          <Sparkles size={13} />
                          {streamContent.trim() ? '重新生成本章' : 'AI 撰写本章'}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 2. 二级任务工具条：渐进式披露辅助能力 + 右侧预览/编辑视图切换 */}
                  <div
                    style={{
                      padding: '0 20px',
                      background: 'var(--color-surface-subtle)',
                      borderBottom: '1px solid var(--color-border)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '12px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div className="bm-tabs-underline" style={{ borderBottom: 'none' }}>
                      <button
                        type="button"
                        onClick={() =>
                          setActiveToolDrawer((prev) => (prev === 'hints' ? 'none' : 'hints'))
                        }
                        className={`bm-tab-underline ${
                          activeToolDrawer === 'hints' ? 'is-active' : ''
                        }`}
                        style={{ padding: '10px 10px' }}
                      >
                        <Info size={13} />
                        <span>招标要点</span>
                        {hasChapterHints && (
                          <span
                            className="bm-tab-count"
                            style={
                              mandatoryHintsCount > 0 && activeToolDrawer !== 'hints'
                                ? {
                                    background: 'var(--color-warning-light)',
                                    color: 'var(--color-warning-hover)',
                                  }
                                : undefined
                            }
                          >
                            {scoringHintsCount + mandatoryHintsCount}
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setActiveToolDrawer((prev) =>
                            prev === 'supplement' ? 'none' : 'supplement',
                          )
                        }
                        className={`bm-tab-underline ${
                          activeToolDrawer === 'supplement' ? 'is-active' : ''
                        }`}
                        style={{ padding: '10px 10px' }}
                      >
                        <FileText size={13} />
                        <span>章节补充素材</span>
                        {supplementDirty ? (
                          <span
                            className="bm-tab-count"
                            style={{
                              background: 'var(--color-warning-light)',
                              color: 'var(--color-warning-hover)',
                            }}
                          >
                            未保存
                          </span>
                        ) : chapterSupplement.trim() ? (
                          <span className="bm-tab-count">已填</span>
                        ) : null}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setActiveToolDrawer((prev) =>
                            prev === 'revision' ? 'none' : 'revision',
                          )
                        }
                        className={`bm-tab-underline ${
                          activeToolDrawer === 'revision' ? 'is-active' : ''
                        }`}
                        style={{ padding: '10px 10px' }}
                      >
                        <RefreshCw size={13} />
                        <span>按修改建议重写</span>
                        {revisionHistory.length > 0 && (
                          <span
                            className="bm-tab-count"
                            title={`本章已记入 ${revisionHistory.length} 条多轮建议上下文`}
                            style={
                              activeToolDrawer !== 'revision'
                                ? {
                                    background: '#f5f3ff',
                                    color: '#7c3aed',
                                  }
                                : undefined
                            }
                          >
                            {revisionHistory.length} 轮
                          </span>
                        )}
                        {revisionInstruction.trim() && (
                          <span
                            aria-hidden="true"
                            style={{
                              width: '6px',
                              height: '6px',
                              borderRadius: '50%',
                              background: 'var(--color-primary)',
                            }}
                          />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setActiveToolDrawer((prev) =>
                            prev === 'expand' ? 'none' : 'expand',
                          )
                        }
                        className={`bm-tab-underline ${
                          activeToolDrawer === 'expand' ? 'is-active' : ''
                        }`}
                        style={{ padding: '10px 10px' }}
                      >
                        <Wand2 size={13} />
                        <span>AI 精修（扩写/润色）</span>
                        {expandPreview && (
                          <span
                            className="bm-tab-count"
                            style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
                          >
                            待确认
                          </span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setActiveToolDrawer((prev) =>
                            prev === 'illustration' ? 'none' : 'illustration',
                          )
                        }
                        className={`bm-tab-underline ${
                          activeToolDrawer === 'illustration' ? 'is-active' : ''
                        }`}
                        style={{ padding: '10px 10px' }}
                      >
                        <ImageIcon size={13} />
                        <span>AI 智能配图</span>
                        {enableIllustration && (
                          <span
                            className="bm-tab-count"
                            style={{
                              background: 'var(--color-success-light)',
                              color: 'var(--color-success)',
                            }}
                          >
                            已开
                          </span>
                        )}
                      </button>
                    </div>

                    {!isStreaming && (streamContent || manualEditMode || chapterVersions.length > 0) && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          padding: '6px 0',
                          flexWrap: 'wrap',
                        }}
                      >
                        {(streamContent || manualEditMode) && (
                          <>
                            <span
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                fontVariantNumeric: 'tabular-nums',
                              }}
                            >
                              {streamContent.trim().length.toLocaleString()} 字
                            </span>

                            <div className="bm-segmented" style={{ padding: '2px' }}>
                              <button
                                type="button"
                                onClick={() => setManualEditMode(false)}
                                className={`bm-segmented-item ${!manualEditMode ? 'is-active' : ''}`}
                                style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                              >
                                <Eye size={12} /> 预览
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setManualEditMode(true);
                                  setTimeout(() => manualEditorRef.current?.focus(), 0);
                                }}
                                className={`bm-segmented-item ${manualEditMode ? 'is-active' : ''}`}
                                style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                              >
                                <Edit3 size={12} /> 编辑
                              </button>
                            </div>
                          </>
                        )}

                        {chapterVersions.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowVersionDrawer((prev) => !prev)}
                            title="查看本章最近 5 版历史版本快照，支持预览全文与一键回退"
                            className={`bm-btn bm-btn-sm ${
                              showVersionDrawer ? 'bm-btn-soft' : 'bm-btn-secondary'
                            }`}
                            style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
                          >
                            <History size={13} />
                            <span>历史版本 ({chapterVersions.length})</span>
                            {showVersionDrawer ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </button>
                        )}

                        {streamContent && (
                          <button
                            type="button"
                            onClick={() => void handleCopyContent()}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                            style={{
                              height: '28px',
                              color: contentCopied ? 'var(--color-success)' : undefined,
                            }}
                          >
                            {contentCopied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
                            {contentCopied ? '已复制' : '复制'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 3. 按需展开的可折叠抽屉区（同一时刻最多展开一个，杜绝表单堆叠压迫感） */}
                  {activeToolDrawer === 'hints' && (
                    <div
                      style={{
                        padding: '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '10px',
                          flexWrap: 'wrap',
                          marginBottom: '12px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章关联得分点与 ★/▲ 实质性要求
                          </span>
                          <span className="bm-section-meta">已自动从招标解读同步并注入 AI</span>
                          {scoringHintsCount > 0 && (
                            <span className="bm-badge bm-badge-warning">得分点 {scoringHintsCount}</span>
                          )}
                          {mandatoryHintsCount > 0 && (
                            <span className="bm-badge bm-badge-danger">★/▲ 参数 {mandatoryHintsCount}</span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => navigate('/interpret')}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                          >
                            查看全部实质性要求 <ArrowRight size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>

                      {hasChapterHints ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                          {scoringHintsCount > 0 && (
                            <div>
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: 'var(--color-text-secondary)',
                                  marginBottom: '6px',
                                }}
                              >
                                关联评分得分点（{scoringHintsCount} 项）
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {chapterHints?.scoring_points?.map((sp, idx) => (
                                  <div
                                    key={`${sp.item}-${idx}`}
                                    style={{
                                      padding: '10px 12px',
                                      background: 'var(--color-surface)',
                                      borderRadius: '8px',
                                      border: '1px solid var(--color-border)',
                                      fontSize: '12.5px',
                                      lineHeight: 1.55,
                                    }}
                                  >
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                      {sp.category && (
                                        <span className="bm-badge bm-badge-neutral">{sp.category}</span>
                                      )}
                                      <span style={{ fontWeight: 600, color: 'var(--color-text)' }}>
                                        {sp.item}
                                      </span>
                                      {sp.score !== undefined && (
                                        <span
                                          className="bm-badge bm-badge-primary"
                                          style={{ fontVariantNumeric: 'tabular-nums' }}
                                        >
                                          {sp.score}分
                                        </span>
                                      )}
                                      {sp.clause_no && (
                                        <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                          {sp.clause_no}
                                        </span>
                                      )}
                                    </div>
                                    {sp.full_score_criteria && (
                                      <div style={{ color: 'var(--color-text-secondary)', marginTop: '4px' }}>
                                        满分标准：{sp.full_score_criteria}
                                      </div>
                                    )}
                                    {sp.evidence_or_focus && (
                                      <div
                                        style={{
                                          color: 'var(--color-success)',
                                          fontSize: '12px',
                                          marginTop: '3px',
                                        }}
                                      >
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
                              <div
                                style={{
                                  fontSize: '12px',
                                  fontWeight: 600,
                                  color: 'var(--color-danger)',
                                  marginBottom: '6px',
                                }}
                              >
                                关联 ★/▲ 实质性技术参数（{mandatoryHintsCount} 项）
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {chapterHints?.mandatory_params?.map((mp, idx) => {
                                  const isStar = mp.marker === '★' || mp.requirement.startsWith('★');
                                  return (
                                    <div
                                      key={`mp-${idx}`}
                                      style={{
                                        padding: '10px 12px',
                                        background: 'var(--color-surface)',
                                        borderRadius: '8px',
                                        border: '1px solid var(--color-border)',
                                        borderLeft: `3px solid ${
                                          isStar ? 'var(--color-danger)' : 'var(--color-warning)'
                                        }`,
                                        fontSize: '12.5px',
                                        lineHeight: 1.55,
                                      }}
                                    >
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                                        <span
                                          className={`bm-badge ${
                                            isStar ? 'bm-badge-danger' : 'bm-badge-warning'
                                          }`}
                                        >
                                          {mp.marker || (isStar ? '★' : '▲')}
                                        </span>
                                        {mp.module && (
                                          <span
                                            style={{
                                              fontSize: '12px',
                                              color: 'var(--color-primary)',
                                              fontWeight: 500,
                                            }}
                                          >
                                            [{mp.module}]
                                          </span>
                                        )}
                                        {mp.clause_no && (
                                          <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                                            {mp.clause_no}
                                          </span>
                                        )}
                                      </div>
                                      <div style={{ color: 'var(--color-text)', marginTop: '4px' }}>
                                        {mp.requirement}
                                      </div>
                                      {mp.evidence_required && (
                                        <div
                                          style={{
                                            fontSize: '12px',
                                            color: 'var(--color-warning-hover)',
                                            marginTop: '3px',
                                          }}
                                        >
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
                      ) : (
                        <div className="bm-callout bm-callout-info" style={{ alignItems: 'center' }}>
                          <Info size={15} style={{ flexShrink: 0 }} />
                          <span>当前章节暂无单独映射的招标要点；撰写时系统仍会自动参考项目整体招标要求与评分标准。</span>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'supplement' && (
                    <div
                      style={{
                        padding: '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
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
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <FileText size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章补充说明与自有素材
                          </span>
                          {supplementDirty && <span className="bm-badge bm-badge-warning">未保存</span>}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => void handleSaveSupplement()}
                            disabled={supplementSaving || isStreaming || !selectedChapterId}
                            className={`bm-btn bm-btn-sm ${
                              supplementDirty ? 'bm-btn-primary' : 'bm-btn-secondary'
                            }`}
                          >
                            {supplementSaving ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Save size={12} />
                            )}
                            保存补充说明
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>
                      <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.55 }}>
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
                        className="bm-textarea"
                      />
                    </div>
                  )}

                  {activeToolDrawer === 'revision' && (
                    <div
                      style={{
                        padding: '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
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
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <Sparkles size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            按修改建议重新生成
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          {revisionInstruction.trim() && (
                            <button
                              type="button"
                              onClick={() => setRevisionInstruction('')}
                              disabled={isStreaming}
                              className="bm-btn bm-btn-ghost bm-btn-sm"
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
                            className="bm-btn bm-btn-primary bm-btn-sm"
                          >
                            <RefreshCw size={12} />
                            按建议重新生成
                          </button>
                          <button
                            type="button"
                            onClick={() => setActiveToolDrawer('none')}
                            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                            title="收起面板"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>

                      {/* 多轮建议上下文记忆区 */}
                      {revisionHistory.length > 0 ? (
                        <div
                          style={{
                            padding: '10px 12px',
                            background: 'var(--color-surface)',
                            border: '1px solid var(--color-border)',
                            borderRadius: '8px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px',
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
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <History size={13} color="#7c3aed" />
                              <span
                                style={{
                                  fontSize: '12.5px',
                                  fontWeight: 600,
                                  color: 'var(--color-text)',
                                }}
                              >
                                多轮建议上下文记忆（共 {revisionHistory.length} 条）
                              </span>
                              {!applyRevisionHistory && (
                                <span
                                  style={{
                                    fontSize: '11.5px',
                                    color: 'var(--color-warning-hover)',
                                  }}
                                >
                                  已暂停携带
                                </span>
                              )}
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                              <label
                                title="勾选后，AI 在落实本轮新建议时将持续遵守下方所有历史修改约束（仅与本轮直接冲突处以最新建议为准）"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  cursor: isStreaming ? 'not-allowed' : 'pointer',
                                  fontSize: '12px',
                                  color: 'var(--color-text-body)',
                                  userSelect: 'none',
                                }}
                              >
                                <input
                                  type="checkbox"
                                  checked={applyRevisionHistory}
                                  disabled={isStreaming}
                                  onChange={(e) => setApplyRevisionHistory(e.target.checked)}
                                  style={{ width: '14px', height: '14px', cursor: isStreaming ? 'not-allowed' : 'pointer' }}
                                />
                                携带历史建议约束
                              </label>

                              <button
                                type="button"
                                disabled={isStreaming || revisionBusy}
                                onClick={() => void handleClearRevisions()}
                                className="bm-btn bm-btn-ghost bm-btn-sm"
                                style={{
                                  height: '24px',
                                  padding: '0 8px',
                                  fontSize: '11.5px',
                                  color: 'var(--color-danger)',
                                }}
                              >
                                <Trash2 size={11} />
                                清空全部
                              </button>
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '5px',
                              maxHeight: '156px',
                              overflowY: 'auto',
                              opacity: applyRevisionHistory ? 1 : 0.55,
                              transition: 'opacity 0.15s ease',
                            }}
                          >
                            {revisionHistory.map((rev, idx) => (
                              <div
                                key={rev.id}
                                style={{
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  justifyContent: 'space-between',
                                  gap: '8px',
                                  padding: '6px 9px',
                                  borderRadius: '6px',
                                  background: 'var(--color-surface-subtle)',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                <button
                                  type="button"
                                  disabled={isStreaming}
                                  onClick={() => handleAppendRevisionChip(rev.instruction)}
                                  title={`${rev.instruction}${
                                    rev.created_at ? `\n记录时间：${formatSnapshotTime(rev.created_at)}` : ''
                                  }\n（点击可填入下方输入框继续补充）`}
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    textAlign: 'left',
                                    background: 'transparent',
                                    border: 'none',
                                    padding: 0,
                                    cursor: isStreaming ? 'not-allowed' : 'pointer',
                                    display: 'flex',
                                    alignItems: 'flex-start',
                                    gap: '6px',
                                    fontSize: '12px',
                                    lineHeight: 1.5,
                                    color: 'var(--color-text-body)',
                                  }}
                                >
                                  <span
                                    style={{
                                      flexShrink: 0,
                                      fontSize: '11px',
                                      fontWeight: 600,
                                      color: '#7c3aed',
                                      background: '#f5f3ff',
                                      border: '1px solid #ddd6fe',
                                      borderRadius: '4px',
                                      padding: '0 5px',
                                      fontVariantNumeric: 'tabular-nums',
                                      marginTop: '1px',
                                    }}
                                  >
                                    #{idx + 1}
                                  </span>
                                  <span style={{ wordBreak: 'break-word', flex: 1 }}>
                                    {rev.instruction}
                                  </span>
                                  {rev.created_at && (
                                    <span
                                      style={{
                                        flexShrink: 0,
                                        fontSize: '11px',
                                        color: 'var(--color-text-muted)',
                                        fontVariantNumeric: 'tabular-nums',
                                        marginLeft: '4px',
                                      }}
                                    >
                                      {formatSnapshotTime(rev.created_at)}
                                    </span>
                                  )}
                                </button>

                                <button
                                  type="button"
                                  disabled={isStreaming || revisionBusy}
                                  onClick={() => void handleDeleteRevision(rev.id)}
                                  title="移除此条历史约束（若已过时或与新要求冲突）"
                                  aria-label={`删除第 ${idx + 1} 条历史修改建议`}
                                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon bm-outline-delete-btn"
                                  style={{ width: '22px', height: '22px', flexShrink: 0 }}
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div
                          style={{
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                            lineHeight: 1.5,
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                          }}
                        >
                          <Info size={13} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                          <span>
                            支持多轮连续精修：每次重写生效的建议会自动记入本章上下文，后续继续提新建议不会冲掉旧约束。
                          </span>
                        </div>
                      )}

                      {/* 快捷修改建议胶囊 */}
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {QUICK_REVISION_CHIPS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={isStreaming}
                            onClick={() => handleAppendRevisionChip(chip)}
                            className="bm-quick-chip"
                            style={{ padding: '4px 10px', fontSize: '12px', gap: '4px' }}
                          >
                            <Plus size={11} />
                            <span>{chip}</span>
                          </button>
                        ))}
                      </div>

                      <textarea
                        rows={2}
                        value={revisionInstruction}
                        disabled={isStreaming}
                        onChange={(e) => setRevisionInstruction(e.target.value)}
                        placeholder="输入您的修改建议（例如：补充双活容灾架构切换流程，将售后响应时间明确为 30 分钟内响应、2 小时到场）..."
                        className="bm-textarea"
                        style={{ minHeight: '68px' }}
                      />

                      {contentDirty && streamContent.trim() && (
                        <div
                          style={{
                            fontSize: '11.5px',
                            color: 'var(--color-warning-hover)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <Info size={12} style={{ flexShrink: 0 }} />
                          <span>
                            检测到有未保存的手动编辑：点击「按建议重新生成」时将自动备份原稿并基于最新编辑内容重写。
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'expand' && (
                    <div
                      style={{
                        padding: '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '12px',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <Wand2 size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600 }}>AI 章节精修（预览对比后确认应用，自动记入版本快照）</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveToolDrawer('none')}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          title="收起"
                        >
                          <X size={14} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                        {([
                          { key: 'expand' as const, label: '扩写充实', desc: '补充技术细节与实施步骤' },
                          { key: 'polish' as const, label: '专业润色', desc: '提升标书规范表达与可读性' },
                          { key: 'condense' as const, label: '精简去水', desc: '去除冗余套话，保留干货' },
                          { key: 'quantify' as const, label: '量化指标', desc: '补充 SLA/数字/标准号承诺' },
                        ]).map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            disabled={expandLoading || !streamContent.trim()}
                            onClick={() => void handleRunChapterExpand(m.key)}
                            className={`bm-btn bm-btn-sm ${expandMode === m.key ? 'bm-btn-primary' : 'bm-btn-secondary'}`}
                            title={m.desc}
                          >
                            {expandLoading && expandMode === m.key ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Sparkles size={12} />
                            )}
                            <span>{m.label}</span>
                          </button>
                        ))}
                        <input
                          type="number"
                          min={200}
                          max={20000}
                          value={expandTargetWords}
                          onChange={(e) => setExpandTargetWords(e.target.value)}
                          placeholder="目标字数（可选）"
                          className="bm-input bm-input-sm"
                          style={{ width: '138px' }}
                        />
                        <input
                          type="text"
                          value={expandInstruction}
                          onChange={(e) => setExpandInstruction(e.target.value)}
                          placeholder="附加精修要求（如：补充等保三级具体指标）"
                          className="bm-input bm-input-sm"
                          style={{ flex: '1 1 220px' }}
                        />
                      </div>

                      {!streamContent.trim() && (
                        <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                          当前章节尚无正文，请先生成正文后再使用 AI 扩写 / 润色 / 精简 / 量化功能。
                        </div>
                      )}

                      {expandPreview && (
                        <div
                          style={{
                            border: '1px solid var(--color-primary-border)',
                            borderRadius: '10px',
                            background: 'var(--color-surface)',
                            padding: '12px 14px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '10px',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12.5px' }}>
                              <span className="bm-badge bm-badge-primary">
                                {expandSelectionRange ? '局部选区精修预览' : '精修对比预览'}
                              </span>
                              <span style={{ color: 'var(--color-text-secondary)' }}>
                                原文 {(expandPreview.original || '').length.toLocaleString()} 字 → 精修后{' '}
                                <strong>{(expandPreview.word_count || (expandPreview.revised || '').length).toLocaleString()} 字</strong>
                              </span>
                            </div>
                            <div style={{ display: 'flex', gap: '8px' }}>
                              <button
                                type="button"
                                onClick={() => {
                                  setExpandPreview(null);
                                  setExpandSelectionRange(null);
                                }}
                                disabled={expandApplying}
                                className="bm-btn bm-btn-secondary bm-btn-sm"
                              >
                                放弃
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleApplyExpandPreview()}
                                disabled={expandApplying}
                                className="bm-btn bm-btn-primary bm-btn-sm"
                              >
                                <Check size={13} />
                                <span>
                                  {expandApplying
                                    ? '应用中...'
                                    : expandSelectionRange
                                      ? '确认替换选区并保存版本'
                                      : '确认应用并保存版本'}
                                </span>
                              </button>
                            </div>
                          </div>

                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '10px' }}>
                            <div>
                              <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-text-secondary)', marginBottom: '4px' }}>
                                原文片段
                              </div>
                              <pre
                                style={{
                                  margin: 0,
                                  padding: '10px',
                                  maxHeight: '240px',
                                  overflowY: 'auto',
                                  whiteSpace: 'pre-wrap',
                                  fontSize: '12px',
                                  lineHeight: 1.6,
                                  background: 'var(--color-surface-subtle)',
                                  borderRadius: '7px',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                {expandPreview.original}
                              </pre>
                            </div>
                            <div>
                              <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--color-primary)', marginBottom: '4px' }}>
                                精修后预览（尚未覆盖正文）
                              </div>
                              <pre
                                style={{
                                  margin: 0,
                                  padding: '10px',
                                  maxHeight: '240px',
                                  overflowY: 'auto',
                                  whiteSpace: 'pre-wrap',
                                  fontSize: '12px',
                                  lineHeight: 1.6,
                                  background: '#f8fbff',
                                  borderRadius: '7px',
                                  border: '1px solid var(--color-primary-border)',
                                }}
                              >
                                {expandPreview.revised}
                              </pre>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {activeToolDrawer === 'illustration' && (
                    <div
                      style={{
                        padding: '16px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                      }}
                    >
                      {(() => {
                        const activeSummary =
                          aiImageActiveBinding && aiImageActiveBinding.provider_id
                            ? `${aiImageActiveBinding.provider_name || aiImageActiveBinding.provider_id}${
                                aiImageActiveBinding.model ? ` · ${aiImageActiveBinding.model}` : ''
                              }`
                            : '未配置配图模型';
                        const selectedProviderInfo = aiImageProvider
                          ? aiImageProviders.find((p) => p.id === aiImageProvider) || null
                          : null;
                        const effectiveConfigured = aiImageProvider
                          ? Boolean(selectedProviderInfo?.configured)
                          : Boolean(aiImageActiveBinding?.provider_id && aiImageActiveBinding?.configured);

                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                            <div
                              style={{
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                gap: '10px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <ImageIcon size={15} color="var(--color-primary)" />
                                <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                                  AI 配图设置（导出 Word/PDF 自动嵌入插图）
                                </span>
                                <span className="bm-badge bm-badge-neutral">
                                  {aiImageProvidersLoading ? '读取默认配置...' : `默认：${activeSummary}`}
                                </span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  onClick={() => navigate('/settings?tab=llm')}
                                  className="bm-btn bm-btn-secondary bm-btn-sm"
                                >
                                  <Settings size={12} /> 前往模型配置
                                </button>
                                <label
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '6px',
                                    cursor: 'pointer',
                                    fontSize: '12.5px',
                                    fontWeight: 600,
                                    color: 'var(--color-text)',
                                  }}
                                >
                                  <input
                                    type="checkbox"
                                    checked={enableIllustration}
                                    onChange={(e) => setEnableIllustration(e.target.checked)}
                                    style={{ width: '15px', height: '15px', cursor: 'pointer' }}
                                  />
                                  启用 AI 配图
                                </label>
                                <button
                                  type="button"
                                  onClick={() => setActiveToolDrawer('none')}
                                  className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                                  title="收起面板"
                                >
                                  <X size={14} />
                                </button>
                              </div>
                            </div>

                            {!enableIllustration ? (
                              <div style={{ fontSize: '12.5px', color: 'var(--color-text-secondary)' }}>
                                勾选「启用 AI 配图」后，可在生成本章时自动生成专业架构/流程图，或输入描述词即时预览并绑定至本章。
                              </div>
                            ) : (
                              <>
                                <div
                                  style={{
                                    display: 'grid',
                                    gridTemplateColumns: '1.3fr 1fr 1fr',
                                    gap: '12px',
                                  }}
                                >
                                  <div>
                                    <label
                                      className="bm-label"
                                      style={{ fontSize: '12px', marginBottom: '4px' }}
                                    >
                                      配图供应商
                                    </label>
                                    <select
                                      value={aiImageProvider}
                                      onChange={(e) => setAiImageProvider(e.target.value)}
                                      className="bm-select bm-select-sm"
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
                                      <div
                                        style={{
                                          fontSize: '11.5px',
                                          color: 'var(--color-warning-hover)',
                                          marginTop: '4px',
                                        }}
                                      >
                                        该供应商尚未配置 Key，请前往模型配置完成设置
                                      </div>
                                    )}
                                  </div>
                                  <div>
                                    <label
                                      className="bm-label"
                                      style={{ fontSize: '12px', marginBottom: '4px' }}
                                    >
                                      配图尺寸
                                    </label>
                                    <select
                                      value={aiImageSize}
                                      onChange={(e) => setAiImageSize(e.target.value)}
                                      className="bm-select bm-select-sm"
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
                                    <label
                                      className="bm-label"
                                      style={{ fontSize: '12px', marginBottom: '4px' }}
                                    >
                                      去水印
                                    </label>
                                    <label
                                      style={{
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        cursor: 'pointer',
                                        fontSize: '12.5px',
                                        color: 'var(--color-text-body)',
                                        height: '30px',
                                      }}
                                    >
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

                                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                  <input
                                    type="text"
                                    value={aiImagePrompt}
                                    onChange={(e) => setAiImagePrompt(e.target.value)}
                                    placeholder="自定义配图描述（留空则根据章节标题自动生成）"
                                    className="bm-input bm-input-sm"
                                    style={{ flex: 1 }}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => void handleGenerateAiImage()}
                                    disabled={aiImageLoading || !aiImagePrompt.trim()}
                                    className="bm-btn bm-btn-soft bm-btn-sm"
                                  >
                                    {aiImageLoading ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <ImageIcon size={12} />
                                    )}
                                    {aiImageLoading ? '生成中...' : '预览配图'}
                                  </button>
                                </div>

                                {aiImageResult && (
                                  <div
                                    style={{
                                      display: 'flex',
                                      gap: '12px',
                                      alignItems: 'flex-start',
                                      padding: '10px',
                                      background: 'var(--color-surface)',
                                      borderRadius: '8px',
                                      border: '1px solid var(--color-border)',
                                    }}
                                  >
                                    <img
                                      src={aiImageResult}
                                      alt="AI配图预览"
                                      style={{
                                        width: '180px',
                                        height: '108px',
                                        objectFit: 'cover',
                                        borderRadius: '6px',
                                        border: '1px solid var(--color-border)',
                                      }}
                                    />
                                    <div style={{ flex: 1 }}>
                                      <div
                                        style={{
                                          fontSize: '12.5px',
                                          color: 'var(--color-success)',
                                          fontWeight: 500,
                                          marginBottom: '6px',
                                        }}
                                      >
                                        已绑定至当前章节，导出文档时自动插入
                                      </div>
                                      {aiImageHistory.length > 1 && (
                                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                          {aiImageHistory.slice(0, 4).map((item, idx) => (
                                            <img
                                              key={idx}
                                              src={item.url}
                                              alt={item.prompt}
                                              onClick={() => setAiImageResult(item.url)}
                                              style={{
                                                width: '48px',
                                                height: '34px',
                                                objectFit: 'cover',
                                                borderRadius: '4px',
                                                cursor: 'pointer',
                                                border:
                                                  aiImageResult === item.url
                                                    ? '2px solid var(--color-primary)'
                                                    : '1px solid var(--color-border)',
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
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* 4. 保存/重写即时提示与流式生成质检（lint）温和提示 */}
                  {chapterLint && !isStreaming && (() => {
                    const bannedHitsRaw = Array.isArray(chapterLint.banned_hits)
                      ? chapterLint.banned_hits
                      : [];
                    const bannedFromHits = bannedHitsRaw
                      .map((h) => {
                        if (typeof h === 'string') return h;
                        if (h && typeof h === 'object') {
                          const obj = h as { phrase?: unknown; count?: unknown };
                          const phrase = String(obj.phrase || '').trim();
                          const count = Number(obj.count ?? 0);
                          return phrase ? (count > 1 ? `${phrase}(×${count})` : phrase) : '';
                        }
                        return '';
                      })
                      .filter(Boolean);
                    const banned =
                      bannedFromHits.length > 0
                        ? bannedFromHits
                        : Array.isArray(chapterLint.banned_phrases)
                          ? chapterLint.banned_phrases.map(String).filter(Boolean)
                          : Array.isArray(chapterLint.generic_phrases)
                            ? chapterLint.generic_phrases.map(String).filter(Boolean)
                            : [];
                    const placeholders = Number(chapterLint.placeholder_count ?? chapterLint.todo_count ?? 0);
                    const lintWarnings = Array.isArray(chapterLint.warnings)
                      ? chapterLint.warnings.map(String).filter(Boolean)
                      : [];
                    if (banned.length === 0 && placeholders === 0 && lintWarnings.length === 0) return null;
                    return (
                      <div style={{ padding: '12px 20px 0' }}>
                        <div
                          className="bm-callout bm-callout-info"
                          style={{
                            padding: '10px 14px',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            flexWrap: 'wrap',
                            gap: '10px',
                          }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', flex: '1 1 320px', fontSize: '12.5px' }}>
                            <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <Info size={14} />
                              <span>标书正文质量提示（温和建议）</span>
                            </div>
                            {banned.length > 0 && (
                              <div>检出可替换套话：{banned.slice(0, 6).join('、')}</div>
                            )}
                            {placeholders > 0 && (
                              <div>正文含 {placeholders} 处「【待补】」占位信息，建议结合企业真实数据进行补充。</div>
                            )}
                            {lintWarnings.length > 0 && (
                              <div>{lintWarnings.slice(0, 3).join('；')}</div>
                            )}
                          </div>
                          <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveToolDrawer('expand');
                                setExpandMode('quantify');
                              }}
                              className="bm-btn bm-btn-soft bm-btn-sm"
                            >
                              <Wand2 size={12} />
                              <span>一键量化精修</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setChapterLint(null)}
                              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                              title="忽略提示"
                            >
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}

                  {chapterSaveMsg && (
                    <div style={{ padding: '12px 20px 0' }}>
                      <div
                        className={`bm-callout ${
                          chapterSaveMsg.type === 'success'
                            ? 'bm-callout-success'
                            : 'bm-callout-danger'
                        }`}
                        style={{ alignItems: 'center', padding: '9px 12px' }}
                      >
                        {chapterSaveMsg.type === 'success' ? (
                          <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
                        ) : (
                          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                        )}
                        <span>{chapterSaveMsg.text}</span>
                      </div>
                    </div>
                  )}

                  {/* 4.5 可折叠历史版本快照与一键回退面板 */}
                  {showVersionDrawer && chapterVersions.length > 0 && !isStreaming && (
                    <div
                      style={{
                        padding: '14px 20px',
                        background: 'var(--color-surface-subtle)',
                        borderBottom: '1px solid var(--color-border)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '10px',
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
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <History size={15} color="var(--color-primary)" />
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            本章历史版本快照（最近 5 版，支持一键回退）
                          </span>
                          <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            共 {chapterVersions.length} 版
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setShowVersionDrawer(false);
                            setPreviewVersionId(null);
                          }}
                          className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
                          title="收起历史版本面板"
                        >
                          <X size={14} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {chapterVersions.map((ver, idx) => {
                          const sourceMeta = getVersionSourceMeta(ver.source);
                          const isPreviewing = previewVersionId === ver.id;
                          const isRestoring = restoringVersionId === ver.id;
                          const previewText =
                            ver.preview?.trim() ||
                            (ver.content || '').replace(/\s+/g, ' ').trim().slice(0, 140);

                          return (
                            <div
                              key={ver.id}
                              style={{
                                padding: '11px 13px',
                                background: 'var(--color-surface)',
                                border: '1px solid var(--color-border)',
                                borderRadius: '8px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '7px',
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
                                <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
                                  <span
                                    style={{
                                      fontSize: '12px',
                                      fontWeight: 700,
                                      color: idx === 0 ? 'var(--color-primary)' : 'var(--color-text)',
                                      fontVariantNumeric: 'tabular-nums',
                                    }}
                                  >
                                    #{idx + 1}
                                    {idx === 0 ? ' 最新备份' : ''}
                                  </span>
                                  <span className={`bm-badge ${sourceMeta.badgeClass}`}>
                                    {sourceMeta.label}
                                  </span>
                                  {ver.note && ver.note !== sourceMeta.label && (
                                    <span
                                      style={{
                                        fontSize: '12px',
                                        color: 'var(--color-text-body)',
                                        fontWeight: 500,
                                      }}
                                    >
                                      {ver.note}
                                    </span>
                                  )}
                                  {ver.created_at && (
                                    <span
                                      title={ver.created_at}
                                      style={{
                                        fontSize: '11.5px',
                                        color: 'var(--color-text-muted)',
                                        fontVariantNumeric: 'tabular-nums',
                                      }}
                                    >
                                      {formatSnapshotTime(ver.created_at)}
                                    </span>
                                  )}
                                  <span
                                    className="bm-badge bm-badge-neutral"
                                    style={{ fontVariantNumeric: 'tabular-nums' }}
                                  >
                                    {(ver.word_count || 0).toLocaleString()} 字
                                  </span>
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewVersionId((prev) => (prev === ver.id ? null : ver.id))
                                    }
                                    className={`bm-btn bm-btn-sm ${
                                      isPreviewing ? 'bm-btn-soft' : 'bm-btn-secondary'
                                    }`}
                                    style={{ height: '26px', padding: '0 9px', fontSize: '12px' }}
                                  >
                                    <Eye size={12} />
                                    {isPreviewing ? '收起全文' : '查看全文'}
                                  </button>

                                  <button
                                    type="button"
                                    disabled={isStreaming || batchRunning || restoringVersionId !== null}
                                    onClick={() => void handleRestoreVersion(ver.id)}
                                    className="bm-btn bm-btn-primary bm-btn-sm"
                                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                                  >
                                    {isRestoring ? (
                                      <Loader2 size={12} className="animate-spin" />
                                    ) : (
                                      <RotateCcw size={12} />
                                    )}
                                    {isRestoring ? '回退中...' : '回退到此版本'}
                                  </button>
                                </div>
                              </div>

                              {previewText && (
                                <div
                                  style={{
                                    fontSize: '12px',
                                    color: 'var(--color-text-secondary)',
                                    lineHeight: 1.55,
                                    display: '-webkit-box',
                                    WebkitLineClamp: 2,
                                    WebkitBoxOrient: 'vertical',
                                    overflow: 'hidden',
                                  }}
                                >
                                  {previewText}
                                </div>
                              )}

                              {isPreviewing && (
                                <pre
                                  style={{
                                    margin: '2px 0 0 0',
                                    padding: '12px 14px',
                                    background: 'var(--color-surface-subtle)',
                                    border: '1px solid var(--color-border)',
                                    borderRadius: '7px',
                                    fontSize: '12.5px',
                                    lineHeight: 1.65,
                                    fontFamily: 'inherit',
                                    color: 'var(--color-text-body)',
                                    whiteSpace: 'pre-wrap',
                                    wordBreak: 'break-word',
                                    maxHeight: '280px',
                                    overflowY: 'auto',
                                  }}
                                >
                                  {ver.content}
                                </pre>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 5. 正文阅读与编辑主体区 */}
                  {chapterLoading && !isStreaming ? (
                    <div className="bm-empty" style={{ padding: '76px 24px', gap: '10px' }}>
                      <Loader2 size={22} className="animate-spin" color="var(--color-primary)" />
                      <span style={{ fontSize: '13px' }}>正在加载本章正文与关联招标要点...</span>
                    </div>
                  ) : !isStreaming && !streamContent && !manualEditMode ? (
                    <div className="bm-empty" style={{ padding: '72px 24px' }}>
                      <PenTool size={30} color="var(--color-text-muted)" style={{ marginBottom: '12px' }} />
                      <div
                        style={{
                          fontSize: '15px',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                          marginBottom: '6px',
                        }}
                      >
                        本章尚未生成正文
                      </div>
                      <p
                        style={{
                          fontSize: '13px',
                          color: 'var(--color-text-secondary)',
                          maxWidth: '460px',
                          margin: '0 auto 20px',
                          lineHeight: 1.65,
                        }}
                      >
                        可先在上方「章节补充素材」中录入专有产品、团队或承诺指标，再由 AI 结合招标要求撰写；也可以直接手动编写或粘贴已有文稿。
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
                          className="bm-btn bm-btn-primary"
                        >
                          <Sparkles size={14} /> AI 撰写本章正文
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setManualEditMode(true);
                            setTimeout(() => manualEditorRef.current?.focus(), 0);
                          }}
                          className="bm-btn bm-btn-secondary"
                        >
                          <Edit3 size={14} /> 直接手动编写 / 粘贴
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveToolDrawer('supplement')}
                          className="bm-btn bm-btn-ghost"
                        >
                          <FileText size={14} /> 先补充本章素材
                        </button>
                      </div>
                    </div>
                  ) : manualEditMode && !isStreaming ? (
                    <div style={{ padding: '20px 24px' }}>
                      <textarea
                        ref={manualEditorRef}
                        value={streamContent}
                        onChange={(e) => {
                          setStreamContent(e.target.value);
                          setContentDirty(true);
                        }}
                        placeholder="在此直接输入、补充修改或粘贴本章正文内容，完成后点击右上角「保存正文修改」..."
                        className="bm-textarea"
                        style={{
                          minHeight: '500px',
                          padding: '16px 18px',
                          fontSize: '14px',
                          lineHeight: 1.75,
                          color: 'var(--color-text)',
                          borderColor: 'var(--color-border)',
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      style={{
                        padding: '24px 28px',
                        minHeight: '440px',
                        maxHeight: '680px',
                        overflowY: 'auto',
                        fontSize: '14px',
                        lineHeight: 1.75,
                        whiteSpace: 'pre-wrap',
                        color: 'var(--color-text-body)',
                        letterSpacing: '0.01em',
                      }}
                    >
                      {streamContent}
                      {isStreaming && (
                        <span style={{ animation: 'blink 1s infinite', color: 'var(--color-primary)' }}>
                          ▊
                        </span>
                      )}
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
        <div className="bm-card bm-card-pad">
          <div className="bm-card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 className="bm-section-title">
                <Shield size={16} color="var(--color-primary)" />
                阶段闸门确认
              </h3>
              {gates.length > 0 && (
                <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  已确认 {confirmedGatesCount}/{gates.length}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setActiveSection('outline')}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              返回标书工作台
            </button>
          </div>
          <p
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              marginBottom: '16px',
              lineHeight: 1.6,
            }}
          >
            闸门为各阶段 AI 产出后的人工放行记录：核对大纲、正文等阶段成果后点击「确认通过」留痕归档。
          </p>

          {gates.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {gates.map((gate, idx) => {
                const isConfirmed = gate.status === 'confirmed';
                const isBlocked = gate.status === 'blocked';
                const accentColor = isConfirmed
                  ? 'var(--color-success)'
                  : isBlocked
                  ? 'var(--color-danger)'
                  : 'var(--color-border-strong)';

                return (
                  <div
                    key={gate.stage}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '15px 18px',
                      border: '1px solid var(--color-border)',
                      borderLeft: `3px solid ${accentColor}`,
                      borderRadius: '10px',
                      background: 'var(--color-surface)',
                      gap: '14px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: '1 1 360px' }}>
                      <div
                        style={{
                          width: '30px',
                          height: '30px',
                          borderRadius: '50%',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          background: isConfirmed
                            ? 'var(--color-success-light)'
                            : isBlocked
                            ? 'var(--color-danger-light)'
                            : 'var(--color-surface-muted)',
                          color: isConfirmed
                            ? 'var(--color-success)'
                            : isBlocked
                            ? 'var(--color-danger)'
                            : 'var(--color-text-secondary)',
                          border: `1px solid ${
                            isConfirmed
                              ? 'var(--color-success-border)'
                              : isBlocked
                              ? 'var(--color-danger-border)'
                              : 'var(--color-border)'
                          }`,
                          fontSize: '13px',
                          fontWeight: 700,
                          fontVariantNumeric: 'tabular-nums',
                          flexShrink: 0,
                          marginTop: '1px',
                        }}
                      >
                        {isConfirmed ? <Check size={14} strokeWidth={2.5} /> : idx + 1}
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: '14px', color: 'var(--color-text)' }}>
                          {gate.label}
                        </div>
                        {gate.items && gate.items.length > 0 && (
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              marginTop: '4px',
                              lineHeight: 1.5,
                            }}
                          >
                            检查项：{gate.items.join('、')}
                          </div>
                        )}
                        {(() => {
                          const preview = getGatePreview(gate.stage);
                          if (!preview) return null;
                          return (
                            <div
                              style={{
                                marginTop: '6px',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '10px',
                                flexWrap: 'wrap',
                              }}
                            >
                              <span style={{ fontSize: '12.5px', color: 'var(--color-text-body)' }}>
                                {preview.text}
                              </span>
                              {preview.jumpTo && gate.status === 'pending' && (
                                <button
                                  type="button"
                                  disabled={preview.jumpTo === 'generate' && chapters.length === 0}
                                  title={
                                    preview.jumpTo === 'generate' && chapters.length === 0
                                      ? '请先在「① 大纲编排与评分覆盖」中生成或保存标书大纲'
                                      : undefined
                                  }
                                  onClick={() => {
                                    if (preview.jumpTo === 'generate' && chapters.length === 0) return;
                                    setActiveSection(preview.jumpTo!);
                                  }}
                                  className="bm-btn bm-btn-soft bm-btn-sm"
                                  style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                                >
                                  {preview.jumpLabel}
                                </button>
                              )}
                            </div>
                          );
                        })()}
                        {isConfirmed && gate.review?.timestamp && (
                          <div
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-success)',
                              marginTop: '5px',
                            }}
                          >
                            {gate.review.reviewer ? `${gate.review.reviewer} ` : ''}于{' '}
                            {new Date(gate.review.timestamp).toLocaleString()} 确认
                            {gate.review.notes ? `：${gate.review.notes}` : ''}
                          </div>
                        )}
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                      <span
                        className={`bm-badge ${
                          isConfirmed
                            ? 'bm-badge-success'
                            : isBlocked
                            ? 'bm-badge-danger'
                            : 'bm-badge-neutral'
                        }`}
                      >
                        {isConfirmed ? '已确认' : isBlocked ? '已阻断' : '待确认'}
                      </span>
                      {gate.status === 'pending' && (
                        <button
                          type="button"
                          onClick={() => void handleConfirmGate(gate.stage)}
                          className="bm-btn bm-btn-primary bm-btn-sm"
                        >
                          确认通过
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="bm-empty" style={{ padding: '40px 20px' }}>
              <Shield size={28} color="var(--color-text-muted)" style={{ marginBottom: '8px' }} />
              <span style={{ fontSize: '13px' }}>暂无闸门信息，请先选择项目并生成大纲</span>
            </div>
          )}
        </div>
      )}

      {/* 全局错误提示条 */}
      {error && (
        <div
          className="bm-callout bm-callout-danger"
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <AlertTriangle size={15} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError('')}
            className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
            style={{ color: 'var(--color-danger)' }}
            title="关闭提示"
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
            inset: 0,
            background: 'rgba(15, 23, 42, 0.42)',
            backdropFilter: 'blur(2px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
          }}
        >
          <div
            className="bm-card bm-card-pad"
            style={{
              width: '440px',
              maxWidth: '90vw',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            <h3
              className="bm-section-title"
              style={{ fontSize: '16px', marginBottom: '10px' }}
            >
              <AlertTriangle size={18} color="var(--color-warning)" /> 覆盖大纲确认
            </h3>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-text-secondary)',
                lineHeight: 1.7,
                whiteSpace: 'pre-line',
                marginBottom: '18px',
              }}
            >
              {overwriteMsg}
            </p>
            <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => {
                  setShowOverwriteConfirm(false);
                  setPendingStructureType(null);
                }}
                className="bm-btn bm-btn-secondary bm-btn-sm"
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
                className="bm-btn bm-btn-danger bm-btn-sm"
              >
                确认覆盖并{pendingStructureType ? '替换大纲' : '重新生成'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        .bm-outline-row {
          border: 1px solid transparent;
          transition: background-color var(--transition-fast), border-color var(--transition-fast);
        }
        .bm-outline-row:hover {
          background: var(--color-surface-subtle);
        }
        .bm-outline-row.is-editing {
          background: var(--color-primary-light);
          border-color: var(--color-primary-border);
        }
        .bm-outline-actions {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          opacity: 0.42;
          flex-shrink: 0;
          transition: opacity var(--transition-fast);
        }
        .bm-outline-row:hover .bm-outline-actions,
        .bm-outline-row:focus-within .bm-outline-actions {
          opacity: 1;
        }
        .bm-outline-delete-btn:hover:not(:disabled) {
          background: var(--color-danger-light);
          color: var(--color-danger);
        }
        .bm-chapter-item {
          width: 100%;
          text-align: left;
          padding: 9px 11px;
          border-radius: 8px;
          border: 1px solid transparent;
          background: transparent;
          transition: background-color var(--transition-fast), border-color var(--transition-fast),
            box-shadow var(--transition-fast);
        }
        .bm-chapter-item:hover:not(:disabled):not(.is-active) {
          background: var(--color-surface-subtle);
          border-color: var(--color-border);
        }
        .bm-chapter-item.is-active {
          background: #f8fbff;
          border-color: var(--color-primary-border);
          box-shadow: inset 3px 0 0 var(--color-primary);
        }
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
