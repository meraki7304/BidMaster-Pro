import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Upload,
  FileSearch,
  FileText,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  BarChart3,
  Shield,
  ShieldAlert,
  BookOpen,
  Eye,
  X,
  File,
  Copy,
  Search,
  Download,
  RefreshCw,
  Sparkles,
  Star,
  Award,
  Layers,
  FileCheck,
  Clock,
  Scale,
  ListChecks,
  Briefcase,
  Send,
  Flag,
} from 'lucide-react';
import {
  interpretApi,
  generateApi,
  getApiErrorMessage,
  type InterpretResult,
  type TenderKeyPoints,
  type TenderKeyPointsSummary,
  type MandatoryTechnicalPoint,
  type QualificationRedlinePoint,
  type ScoringKeyPoint,
  type CommercialContractPoint,
  type SubmissionFormatPoint,
  type RiskClarificationPoint,
  type ScoringMatrixData,
  type ScoringMatrixRow,
  type RiskAlertData,
  type RiskAlertItem,
} from '../services/api';
import { useAppStore } from '../stores/appStore';
import StepHeader from '../components/common/StepHeader';

type Step = 'upload' | 'parse' | 'interpret' | 'done';
type ResultTab = 'key_points' | 'mandatory' | 'scoring_matrix' | 'risk_alert' | 'dimensions';
type QuickFilter = 'all' | 'star' | 'triangle' | 'redline' | 'evidence';
type SeverityFilter = 'all' | 'critical' | 'high' | 'medium' | 'low';
type MandatoryMarkerFilter = 'all' | 'star' | 'triangle' | 'other';
type MandatorySectionFilter = 'all' | 'params' | 'disqualification' | 'qualifications' | 'commercial';

interface DocInfo {
  id: string;
  file_name: string;
  file_size: number;
  type: string;
  parsed: boolean;
  created_at: string;
}

interface ParseResult {
  project_id: string;
  text_length: number;
  tables_count: number;
  sections_count: number;
  sections: Array<{ title: string; level: number }>;
  doc_metadata: Record<string, unknown>;
}

interface TaskInfo {
  progress: number;
  message: string;
}

const STEP_CONFIG: Array<{ key: Step; label: string; icon: typeof Upload }> = [
  { key: 'upload', label: '上传文件', icon: Upload },
  { key: 'parse', label: '解析文件', icon: FileText },
  { key: 'interpret', label: 'AI解读', icon: FileSearch },
  { key: 'done', label: '完成', icon: CheckCircle2 },
];

const KP_SECTIONS = [
  { key: 'mandatory_technical', label: '技术与服务参数', shortLabel: '★/▲ 技术参数', color: '#dc2626' },
  { key: 'qualification_redlines', label: '废标红线与资格门槛', shortLabel: '废标红线', color: '#be123c' },
  { key: 'scoring_points', label: '评分细则得分点', shortLabel: '评分细则', color: '#059669' },
  { key: 'commercial_contract', label: '商务报价与合同硬指标', shortLabel: '商务合同', color: '#d97706' },
  { key: 'submission_format', label: '签署封装与递交硬性点', shortLabel: '签署递交', color: '#0284c7' },
  { key: 'risk_clarification', label: '排他风险与质疑澄清点', shortLabel: '风险澄清', color: '#ea580c' },
] as const;

type KpSectionKey = (typeof KP_SECTIONS)[number]['key'];

const SEVERITY_META: Record<
  string,
  {
    label: string;
    color: string;
    bg: string;
    border: string;
    badgeBg: string;
    badgeClass: string;
    accentClass: string;
  }
> = {
  critical: {
    label: '致命风险',
    color: '#dc2626',
    bg: '#fef2f2',
    border: '#fecaca',
    badgeBg: '#fee2e2',
    badgeClass: 'bm-badge bm-badge-danger',
    accentClass: 'bm-kpi-accent-danger',
  },
  high: {
    label: '高风险',
    color: '#d97706',
    bg: '#fffbeb',
    border: '#fde68a',
    badgeBg: '#fef3c7',
    badgeClass: 'bm-badge bm-badge-warning',
    accentClass: 'bm-kpi-accent-warning',
  },
  medium: {
    label: '中风险',
    color: '#b45309',
    bg: '#fffbeb',
    border: '#fde68a',
    badgeBg: '#fef3c7',
    badgeClass: 'bm-badge bm-badge-warning',
    accentClass: 'bm-kpi-accent-warning',
  },
  low: {
    label: '低风险',
    color: '#059669',
    bg: '#ecfdf5',
    border: '#a7f3d0',
    badgeBg: '#d1fae5',
    badgeClass: 'bm-badge bm-badge-success',
    accentClass: 'bm-kpi-accent-success',
  },
};

const RISK_CATEGORY_LABELS: Record<string, string> = {
  exclusionary: '排他性条款',
  biased_scoring: '倾向性评分',
  unreasonable: '不合理要求',
  compliance: '合规性风险',
};

const SCORE_CATEGORY_COLORS: Record<string, string> = {
  技术: '#2563eb',
  技术分: '#2563eb',
  商务: '#d97706',
  商务分: '#d97706',
  价格: '#059669',
  价格分: '#059669',
  服务: '#7c3aed',
  服务分: '#7c3aed',
  资信: '#0891b2',
};

const FALLBACK_BAR_COLORS = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#64748b'];

function getScoreCategoryColor(category: string, index: number): string {
  const trimmed = (category || '').trim();
  if (SCORE_CATEGORY_COLORS[trimmed]) return SCORE_CATEGORY_COLORS[trimmed];
  if (trimmed.includes('技术')) return '#2563eb';
  if (trimmed.includes('商务') || trimmed.includes('资信') || trimmed.includes('业绩')) return '#d97706';
  if (trimmed.includes('价格') || trimmed.includes('报价')) return '#059669';
  if (trimmed.includes('服务') || trimmed.includes('售后')) return '#7c3aed';
  return FALLBACK_BAR_COLORS[index % FALLBACK_BAR_COLORS.length];
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

function formatScore(val: number): string {
  if (!Number.isFinite(val)) return '0';
  return Number.isInteger(val) ? String(val) : String(Math.round(val * 100) / 100);
}

function stripInternalKeys(dims: unknown): Record<string, unknown> | null {
  if (!dims || typeof dims !== 'object' || Array.isArray(dims)) return null;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dims as Record<string, unknown>)) {
    if (!k.startsWith('_')) {
      clean[k] = v;
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

function normalizeKeyPoints(raw: unknown): TenderKeyPoints | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const hasArrays =
    Array.isArray(obj.mandatory_technical) ||
    Array.isArray(obj.qualification_redlines) ||
    Array.isArray(obj.scoring_points) ||
    Array.isArray(obj.commercial_contract) ||
    Array.isArray(obj.submission_format) ||
    Array.isArray(obj.risk_clarification);
  const hasSummary = Boolean(obj.summary && typeof obj.summary === 'object');
  if (!hasArrays && !hasSummary) return null;

  const mandatory_technical = Array.isArray(obj.mandatory_technical)
    ? (obj.mandatory_technical as MandatoryTechnicalPoint[])
    : [];
  const qualification_redlines = Array.isArray(obj.qualification_redlines)
    ? (obj.qualification_redlines as QualificationRedlinePoint[])
    : [];
  const scoring_points = Array.isArray(obj.scoring_points)
    ? (obj.scoring_points as ScoringKeyPoint[])
    : [];
  const commercial_contract = Array.isArray(obj.commercial_contract)
    ? (obj.commercial_contract as CommercialContractPoint[])
    : [];
  const submission_format = Array.isArray(obj.submission_format)
    ? (obj.submission_format as SubmissionFormatPoint[])
    : [];
  const risk_clarification = Array.isArray(obj.risk_clarification)
    ? (obj.risk_clarification as RiskClarificationPoint[])
    : [];

  const rawSummary = (hasSummary ? obj.summary : {}) as Partial<TenderKeyPointsSummary>;
  const computedTotal =
    mandatory_technical.length +
    qualification_redlines.length +
    scoring_points.length +
    commercial_contract.length +
    submission_format.length +
    risk_clarification.length;
  const computedStar = mandatory_technical.filter(
    (x) => x.level === 'star' || (x.marker && x.marker.includes('★')),
  ).length;
  const computedTriangle = mandatory_technical.filter(
    (x) => x.level === 'triangle' || (x.marker && x.marker.includes('▲')),
  ).length;
  const computedDisq = qualification_redlines.filter((x) => x.is_disqualification).length;
  const computedTotalScore =
    Math.round(scoring_points.reduce((acc, x) => acc + (Number(x.score) || 0), 0) * 100) / 100;
  const computedHighRisk = risk_clarification.filter(
    (x) => x.severity === 'critical' || x.severity === 'high',
  ).length;

  return {
    summary: {
      total_points: typeof rawSummary.total_points === 'number' ? rawSummary.total_points : computedTotal,
      star_mandatory_count:
        typeof rawSummary.star_mandatory_count === 'number' ? rawSummary.star_mandatory_count : computedStar,
      triangle_important_count:
        typeof rawSummary.triangle_important_count === 'number'
          ? rawSummary.triangle_important_count
          : computedTriangle,
      disqualification_count:
        typeof rawSummary.disqualification_count === 'number' ? rawSummary.disqualification_count : computedDisq,
      scoring_items_count:
        typeof rawSummary.scoring_items_count === 'number'
          ? rawSummary.scoring_items_count
          : scoring_points.length,
      total_score: typeof rawSummary.total_score === 'number' ? rawSummary.total_score : computedTotalScore,
      high_risk_count:
        typeof rawSummary.high_risk_count === 'number' ? rawSummary.high_risk_count : computedHighRisk,
    },
    mandatory_technical,
    qualification_redlines,
    scoring_points,
    commercial_contract,
    submission_format,
    risk_clarification,
  };
}

function normalizeScoringMatrix(raw: unknown): ScoringMatrixData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawRows = Array.isArray(obj.rows) ? (obj.rows as ScoringMatrixRow[]) : [];
  if (rawRows.length === 0) return null;

  const rows: ScoringMatrixRow[] = rawRows.map((row, idx) => ({
    ...row,
    seq: row.seq ?? idx + 1,
    category: row.category || '未分类',
    item: row.item || '',
    score: Number(row.score) || 0,
    criteria: row.criteria || '',
  }));

  const computedTotal = Math.round(rows.reduce((sum, r) => sum + (Number(r.score) || 0), 0) * 100) / 100;
  const computedCats: Record<string, number> = {};
  for (const r of rows) {
    const cat = r.category || '未分类';
    computedCats[cat] = Math.round(((computedCats[cat] || 0) + (Number(r.score) || 0)) * 100) / 100;
  }

  const rawCats =
    obj.category_scores && typeof obj.category_scores === 'object' && !Array.isArray(obj.category_scores)
      ? (obj.category_scores as Record<string, number>)
      : null;

  return {
    rows,
    total_score: typeof obj.total_score === 'number' && obj.total_score > 0 ? obj.total_score : computedTotal,
    category_scores: rawCats && Object.keys(rawCats).length > 0 ? rawCats : computedCats,
    row_count: typeof obj.row_count === 'number' ? obj.row_count : rows.length,
    source: typeof obj.source === 'string' ? obj.source : undefined,
  };
}

function normalizeRiskFlags(raw: unknown): RiskAlertData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const risks = Array.isArray(obj.risks) ? (obj.risks as RiskAlertItem[]) : [];
  const hasMeta =
    typeof obj.overall_risk_level === 'string' ||
    typeof obj.total_risks === 'number' ||
    (Array.isArray(obj.actionable_recommendations) && obj.actionable_recommendations.length > 0);
  if (risks.length === 0 && !hasMeta) return null;

  const computedBySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const r of risks) {
    const sev = (r.severity || 'medium').toLowerCase();
    if (sev === 'critical') computedBySeverity.critical += 1;
    else if (sev === 'high') computedBySeverity.high += 1;
    else if (sev === 'low') computedBySeverity.low += 1;
    else computedBySeverity.medium += 1;
  }

  const rawBySev =
    obj.by_severity && typeof obj.by_severity === 'object'
      ? (obj.by_severity as Record<string, number | undefined>)
      : null;

  return {
    total_risks: typeof obj.total_risks === 'number' ? obj.total_risks : risks.length,
    by_severity: rawBySev
      ? {
          critical: rawBySev.critical ?? computedBySeverity.critical,
          high: rawBySev.high ?? computedBySeverity.high,
          medium: rawBySev.medium ?? computedBySeverity.medium,
          low: rawBySev.low ?? computedBySeverity.low,
        }
      : computedBySeverity,
    risks,
    overall_risk_level:
      typeof obj.overall_risk_level === 'string'
        ? obj.overall_risk_level
        : computedBySeverity.critical > 0
          ? 'critical'
          : computedBySeverity.high > 0
            ? 'high'
            : computedBySeverity.medium > 0
              ? 'medium'
              : 'low',
    actionable_recommendations: Array.isArray(obj.actionable_recommendations)
      ? obj.actionable_recommendations.map((x) => String(x))
      : [],
    has_critical_risks: Boolean(obj.has_critical_risks || computedBySeverity.critical > 0),
  };
}

function deriveMatrixFromKeyPoints(kp: TenderKeyPoints | null): ScoringMatrixData | null {
  if (!kp || !kp.scoring_points || kp.scoring_points.length === 0) return null;
  const rows: ScoringMatrixRow[] = kp.scoring_points.map((sp, idx) => ({
    seq: idx + 1,
    clause_no: sp.clause_no,
    category: sp.category || '未分类',
    item: sp.item,
    score: Number(sp.score) || 0,
    criteria: sp.full_score_criteria,
    evidence_or_focus: sp.evidence_or_focus,
    response_section: sp.suggested_section,
  }));
  return normalizeScoringMatrix({ rows, source: 'key_points' });
}

function deriveRisksFromKeyPoints(kp: TenderKeyPoints | null): RiskAlertData | null {
  if (!kp || !kp.risk_clarification || kp.risk_clarification.length === 0) return null;
  const risks: RiskAlertItem[] = kp.risk_clarification.map((rc) => ({
    id: rc.id,
    category: rc.category,
    title: rc.category || '风险条款',
    content: rc.clause_content,
    location: rc.clause_no,
    severity: rc.severity,
    analysis: rc.analysis,
    suggestion: rc.action_suggestion,
  }));
  return normalizeRiskFlags({ risks });
}

interface NormalizedMandatoryParam {
  id: string;
  marker: string;
  kind: 'star' | 'triangle' | 'other';
  module: string;
  content: string;
  clause_no: string;
  evidence_required: string;
  source_quote: string;
}

interface NormalizedDisqualificationClause {
  id: string;
  content: string;
  severity: string;
  isCritical: boolean;
  clause_no: string;
  consequence: string;
}

interface NormalizedHardQualification {
  id: string;
  type: string;
  content: string;
  clause_no: string;
  evidence_required: string;
  is_disqualification: boolean;
}

interface NormalizedCommercialRedline {
  id: string;
  topic: string;
  value: string;
  detail: string;
  clause_no: string;
  is_redline: boolean;
}

interface ScoringWeightEntry {
  key: string;
  label: string;
  value: string;
  pct: number;
  scoreDetail?: string;
  color: string;
}

interface NormalizedMandatoryView {
  source: 'deep_scan' | 'derived';
  mandatory_params: NormalizedMandatoryParam[];
  disqualification_clauses: NormalizedDisqualificationClause[];
  hard_qualifications: NormalizedHardQualification[];
  commercial_redlines: NormalizedCommercialRedline[];
  scoring_weights: ScoringWeightEntry[];
  starCount: number;
  triangleCount: number;
  otherParamCount: number;
  totalCount: number;
  raw: Record<string, unknown> | null;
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

function classifyMandatoryMarker(marker: string, level: string, content: string): 'star' | 'triangle' | 'other' {
  const m = marker || '';
  const lv = (level || '').toLowerCase();
  const c = content || '';
  if (m.includes('★') || lv === 'star' || c.startsWith('★')) return 'star';
  if (m.includes('▲') || lv === 'triangle' || c.startsWith('▲')) return 'triangle';
  return 'other';
}

function extractWeightNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const m = val.trim().match(/(\d+(?:\.\d+)?)/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function buildScoringWeightEntries(
  rawWeights: unknown,
  matrix: ScoringMatrixData | null,
  kp: TenderKeyPoints | null,
  dims: Record<string, unknown> | null,
): ScoringWeightEntry[] {
  const canonicalMeta: Array<[string, string, string]> = [
    ['technical', '技术', '#059669'],
    ['commercial', '商务', '#2563eb'],
    ['price', '价格', '#d97706'],
    ['service', '服务', '#7c3aed'],
  ];

  // 1) 优先使用深度扫描提取的 scoring_weights（忽略全 0 占位）
  if (rawWeights && typeof rawWeights === 'object' && !Array.isArray(rawWeights)) {
    const wObj = rawWeights as Record<string, unknown>;
    const tempEntries: Array<{ key: string; label: string; rawVal: unknown; num: number | null; color: string }> = [];
    for (const [k, label, color] of canonicalMeta) {
      const v = wObj[k];
      if (v === undefined || v === null || v === '') continue;
      const num = extractWeightNumber(v);
      if (num !== null && num <= 0) continue;
      tempEntries.push({ key: k, label, rawVal: v, num, color });
    }
    const knownKeys = new Set(canonicalMeta.map(([k]) => k));
    for (const [k, v] of Object.entries(wObj)) {
      if (knownKeys.has(k) || v === undefined || v === null || v === '') continue;
      const num = extractWeightNumber(v);
      if (num !== null && num <= 0) continue;
      tempEntries.push({ key: k, label: k, rawVal: v, num, color: '#475569' });
    }
    if (tempEntries.length > 0) {
      const sumNums = tempEntries.reduce((acc, e) => acc + (e.num ?? 0), 0);
      return tempEntries.map((e) => {
        const s = String(e.rawVal).trim();
        const hasPercent = s.includes('%');
        const pct =
          e.num !== null && sumNums > 0
            ? Math.round((e.num / sumNums) * 1000) / 10
            : 0;
        let displayVal = s;
        if (typeof e.rawVal === 'number' || /^\d+(?:\.\d+)?$/.test(s)) {
          displayVal =
            sumNums >= 99 && sumNums <= 101
              ? `${formatScore(e.num ?? 0)}%`
              : `${formatScore(pct)}%`;
        } else if (!hasPercent && e.num !== null && sumNums > 0 && sumNums !== 100) {
          displayVal = `${formatScore(pct)}%`;
        }
        const scoreDetail =
          e.num !== null && (sumNums < 99 || sumNums > 101) ? `${formatScore(e.num)}分` : undefined;
        return {
          key: e.key,
          label: e.label,
          value: displayVal,
          pct,
          scoreDetail,
          color: e.color,
        };
      });
    }
  }

  // 2) 从 scoringMatrix 或 keyPoints.scoring_points 推导分类权重分布
  const rawCategoryScores: Array<[string, number]> = [];
  if (matrix?.category_scores && Object.keys(matrix.category_scores).length > 0) {
    for (const [cat, score] of Object.entries(matrix.category_scores)) {
      const n = Number(score) || 0;
      if (n > 0) rawCategoryScores.push([cat, n]);
    }
  } else if (kp?.scoring_points && kp.scoring_points.length > 0) {
    const map = new Map<string, number>();
    for (const sp of kp.scoring_points) {
      const cat = (sp.category || '其他').trim() || '其他';
      const n = Number(sp.score) || 0;
      if (n > 0) {
        map.set(cat, Math.round(((map.get(cat) || 0) + n) * 100) / 100);
      }
    }
    rawCategoryScores.push(...Array.from(map.entries()));
  }

  if (rawCategoryScores.length > 0) {
    const buckets = new Map<string, { label: string; score: number; color: string }>();
    for (const [cat, score] of rawCategoryScores) {
      let key = cat;
      let label = cat;
      let color = getScoreCategoryColor(cat, buckets.size);
      if (cat.includes('价格') || cat.includes('报价')) {
        key = 'price';
        label = '价格';
        color = '#d97706';
      } else if (cat.includes('商务') || cat.includes('资信') || cat.includes('业绩') || cat.includes('资质')) {
        key = 'commercial';
        label = '商务';
        color = '#2563eb';
      } else if (cat.includes('技术') || cat.includes('方案') || cat.includes('实施')) {
        key = 'technical';
        label = '技术';
        color = '#059669';
      } else if (cat.includes('服务') || cat.includes('售后')) {
        key = 'service';
        label = '服务';
        color = '#7c3aed';
      }
      const prev = buckets.get(key);
      if (prev) {
        prev.score = Math.round((prev.score + score) * 100) / 100;
      } else {
        buckets.set(key, { label, score, color });
      }
    }
    const order = ['technical', 'commercial', 'price', 'service'];
    const ordered = [
      ...order.filter((k) => buckets.has(k)).map((k) => [k, buckets.get(k)!] as const),
      ...Array.from(buckets.entries()).filter(([k]) => !order.includes(k)),
    ];
    const total = ordered.reduce((sum, [, b]) => sum + b.score, 0);
    if (total > 0) {
      return ordered.map(([key, b]) => {
        const pct = Math.round((b.score / total) * 1000) / 10;
        return {
          key,
          label: b.label,
          value: `${formatScore(pct)}%`,
          pct,
          scoreDetail: `${formatScore(b.score)}分`,
          color: b.color,
        };
      });
    }
  }

  // 3) 兜底：从 15 维度 scoring 读取权重字段
  const scoringDim =
    dims?.scoring && typeof dims.scoring === 'object' && !Array.isArray(dims.scoring)
      ? (dims.scoring as Record<string, unknown>)
      : null;
  if (scoringDim) {
    const fallbackEntries: Array<{ key: string; label: string; rawVal: unknown; num: number | null; color: string }> = [];
    const dimMap: Array<[string, string, string, string]> = [
      ['technical_weight', 'technical', '技术', '#059669'],
      ['business_weight', 'commercial', '商务', '#2563eb'],
      ['price_weight', 'price', '价格', '#d97706'],
    ];
    for (const [srcKey, key, label, color] of dimMap) {
      const v = scoringDim[srcKey];
      if (v === undefined || v === null || v === '') continue;
      const num = extractWeightNumber(v);
      if (num !== null && num <= 0) continue;
      fallbackEntries.push({ key, label, rawVal: v, num, color });
    }
    if (fallbackEntries.length > 0) {
      const sum = fallbackEntries.reduce((acc, e) => acc + (e.num ?? 0), 0);
      return fallbackEntries.map((e) => {
        const pct = e.num !== null && sum > 0 ? Math.round((e.num / sum) * 1000) / 10 : 0;
        const s = String(e.rawVal).trim();
        return {
          key: e.key,
          label: e.label,
          value: /^\d+(?:\.\d+)?$/.test(s) ? `${formatScore(e.num ?? 0)}%` : s,
          pct,
          color: e.color,
        };
      });
    }
  }

  return [];
}

function finalizeMandatoryView(
  source: 'deep_scan' | 'derived',
  params: NormalizedMandatoryParam[],
  disqualification: NormalizedDisqualificationClause[],
  qualifications: NormalizedHardQualification[],
  commercial: NormalizedCommercialRedline[],
  weights: ScoringWeightEntry[],
  raw: Record<string, unknown> | null,
): NormalizedMandatoryView | null {
  const kindOrder: Record<'star' | 'triangle' | 'other', number> = { star: 0, triangle: 1, other: 2 };
  const sortedParams = [...params].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind]);
  const starCount = sortedParams.filter((p) => p.kind === 'star').length;
  const triangleCount = sortedParams.filter((p) => p.kind === 'triangle').length;
  const otherParamCount = sortedParams.length - starCount - triangleCount;
  const totalCount =
    sortedParams.length + disqualification.length + qualifications.length + commercial.length;

  if (totalCount === 0 && weights.length === 0) return null;

  return {
    source,
    mandatory_params: sortedParams,
    disqualification_clauses: disqualification,
    hard_qualifications: qualifications,
    commercial_redlines: commercial,
    scoring_weights: weights,
    starCount,
    triangleCount,
    otherParamCount,
    totalCount,
    raw,
  };
}

function normalizeMandatoryData(
  raw: Record<string, unknown> | null,
  matrix: ScoringMatrixData | null,
  kp: TenderKeyPoints | null,
  dims: Record<string, unknown> | null,
): NormalizedMandatoryView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mData: Record<string, unknown> =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : raw;

  const mandatory_params: NormalizedMandatoryParam[] = asRecordList(mData.mandatory_params).map((item, idx) => {
    const content = pickString(item, 'content', 'requirement', 'description') || '-';
    const rawMarker = pickString(item, 'marker');
    const level = pickString(item, 'level');
    const kind = classifyMandatoryMarker(rawMarker, level, content);
    return {
      id: pickString(item, 'id', 'param_id') || `MP-${String(idx + 1).padStart(3, '0')}`,
      marker: kind === 'star' ? '★' : kind === 'triangle' ? '▲' : rawMarker,
      kind,
      module: pickString(item, 'module', 'category') || '技术',
      content,
      clause_no: pickString(item, 'clause_no', 'source_location'),
      evidence_required: pickString(item, 'evidence_required'),
      source_quote: pickString(item, 'source_quote'),
    };
  });

  const disqualification_clauses: NormalizedDisqualificationClause[] = asRecordList(
    mData.disqualification_clauses,
  ).map((item, idx) => {
    const sevRaw = pickString(item, 'severity').toLowerCase();
    const isCritical =
      sevRaw === '' ||
      sevRaw === 'critical' ||
      sevRaw === 'high' ||
      sevRaw.includes('致命') ||
      sevRaw.includes('废标');
    return {
      id: pickString(item, 'id', 'clause_id') || `DQ-${String(idx + 1).padStart(3, '0')}`,
      content: pickString(item, 'content', 'clause_content', 'requirement', 'description') || '-',
      severity: sevRaw || 'critical',
      isCritical,
      clause_no: pickString(item, 'clause_no'),
      consequence: pickString(item, 'consequence'),
    };
  });

  const hard_qualifications: NormalizedHardQualification[] = asRecordList(mData.hard_qualifications).map(
    (item, idx) => ({
      id: pickString(item, 'id') || `HQ-${String(idx + 1).padStart(3, '0')}`,
      type: pickString(item, 'type', 'category') || '资格门槛',
      content: pickString(item, 'content', 'requirement', 'description') || '-',
      clause_no: pickString(item, 'clause_no'),
      evidence_required: pickString(item, 'evidence_required'),
      is_disqualification: Boolean(item.is_disqualification),
    }),
  );

  const commercial_redlines: NormalizedCommercialRedline[] = asRecordList(mData.commercial_redlines)
    .map((item, idx) => {
      const value = pickString(item, 'value', 'content', 'requirement') || '-';
      const rawDetail = pickString(item, 'detail', 'description', 'content');
      const detail = rawDetail && rawDetail !== value ? rawDetail : '';
      return {
        id: pickString(item, 'id') || `CR-${String(idx + 1).padStart(3, '0')}`,
        topic: pickString(item, 'topic', 'category', 'name') || `商务条款 ${idx + 1}`,
        value,
        detail,
        clause_no: pickString(item, 'clause_no'),
        is_redline: item.is_redline !== false,
      };
    })
    .sort((a, b) => Number(b.is_redline) - Number(a.is_redline));

  const weights = buildScoringWeightEntries(mData.scoring_weights, matrix, kp, dims);

  return finalizeMandatoryView(
    'deep_scan',
    mandatory_params,
    disqualification_clauses,
    hard_qualifications,
    commercial_redlines,
    weights,
    mData,
  );
}

function deriveMandatoryFromKeyPoints(
  kp: TenderKeyPoints | null,
  matrix: ScoringMatrixData | null,
  dims: Record<string, unknown> | null,
): NormalizedMandatoryView | null {
  const mandatory_params: NormalizedMandatoryParam[] = (kp?.mandatory_technical || []).map((mt, idx) => {
    const kind = classifyMandatoryMarker(mt.marker || '', mt.level || '', mt.requirement || '');
    return {
      id: mt.id || `MP-${String(idx + 1).padStart(3, '0')}`,
      marker: kind === 'star' ? '★' : kind === 'triangle' ? '▲' : mt.marker || '',
      kind,
      module: mt.module || '通用技术要求',
      content: mt.requirement || '-',
      clause_no: mt.clause_no || '',
      evidence_required: mt.evidence_required || '',
      source_quote: mt.source_quote || '',
    };
  });

  const disqualification_clauses: NormalizedDisqualificationClause[] = (kp?.qualification_redlines || [])
    .filter((qr) => qr.is_disqualification)
    .map((qr, idx) => ({
      id: qr.id || `DQ-${String(idx + 1).padStart(3, '0')}`,
      content: qr.requirement || '-',
      severity: 'critical',
      isCritical: true,
      clause_no: qr.clause_no || '',
      consequence: qr.consequence || '资格审查不通过 / 废标',
    }));

  // 兼容旧项目（无 keyPoints 但有 15 维度 disqualification）
  if (disqualification_clauses.length === 0 && dims?.disqualification && typeof dims.disqualification === 'object') {
    const disqDim = dims.disqualification as Record<string, unknown>;
    const rawList = [
      ...asRecordList(disqDim.disqualification_clauses),
      ...asRecordList(disqDim.mandatory_conditions),
      ...asRecordList(disqDim.substantive_requirements),
    ];
    rawList.forEach((item, idx) => {
      const content = pickString(item, 'content', 'requirement', 'description');
      if (content) {
        disqualification_clauses.push({
          id: `DQ-${String(idx + 1).padStart(3, '0')}`,
          content,
          severity: 'critical',
          isCritical: true,
          clause_no: pickString(item, 'clause_no'),
          consequence: pickString(item, 'consequence') || '负偏离或不满足将导致废标',
        });
      }
    });
  }

  const hard_qualifications: NormalizedHardQualification[] = (kp?.qualification_redlines || []).map(
    (qr, idx) => ({
      id: qr.id || `HQ-${String(idx + 1).padStart(3, '0')}`,
      type: qr.category || '资格门槛',
      content: qr.requirement || '-',
      clause_no: qr.clause_no || '',
      evidence_required: qr.evidence_required || '',
      is_disqualification: Boolean(qr.is_disqualification),
    }),
  );

  const commercial_redlines: NormalizedCommercialRedline[] = [...(kp?.commercial_contract || [])]
    .sort((a, b) => Number(Boolean(b.is_redline)) - Number(Boolean(a.is_redline)))
    .map((cc, idx) => ({
      id: cc.id || `CR-${String(idx + 1).padStart(3, '0')}`,
      topic: cc.topic || `商务条款 ${idx + 1}`,
      value: cc.value || '-',
      detail: cc.detail && cc.detail !== cc.value ? cc.detail : '',
      clause_no: cc.clause_no || '',
      is_redline: Boolean(cc.is_redline),
    }));

  const weights = buildScoringWeightEntries(null, matrix, kp, dims);

  return finalizeMandatoryView(
    'derived',
    mandatory_params,
    disqualification_clauses,
    hard_qualifications,
    commercial_redlines,
    weights,
    null,
  );
}

function matchesSearch(keyword: string, values: Array<string | number | undefined | null>): boolean {
  if (!keyword) return true;
  const q = keyword.toLowerCase();
  return values.some((v) => v !== undefined && v !== null && String(v).toLowerCase().includes(q));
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
        className="bm-btn bm-btn-secondary bm-btn-sm"
        style={{
          position: 'absolute',
          top: '8px',
          right: '8px',
          zIndex: 1,
          ...(copied
            ? {
                background: 'var(--color-success-light)',
                borderColor: 'var(--color-success-border)',
                color: 'var(--color-success)',
              }
            : {}),
        }}
      >
        {copied ? <CheckCircle2 size={13} /> : <Copy size={13} />}
        <span>{copied ? '已复制' : '复制 JSON'}</span>
      </button>
      <pre
        style={{
          background: 'var(--color-surface-subtle)',
          padding: '14px 16px',
          paddingRight: '96px',
          borderRadius: 'var(--radius-md)',
          fontSize: '12px',
          lineHeight: 1.6,
          fontFamily: 'var(--font-mono)',
          color: 'var(--color-text-body)',
          overflow: 'auto',
          maxHeight: maxheight,
          border: '1px solid var(--color-border)',
          margin: 0,
        }}
      >
        {jsonStr}
      </pre>
    </div>
  );
}

const FIELD_LABELS: Record<string, string> = {
  project_name: '项目名称',
  project_code: '项目编号',
  procurement_method: '采购方式',
  budget_amount: '预算金额',
  procurement_unit: '采购人',
  project_overview: '项目概况',
  unit_name: '单位名称',
  address: '地址',
  contact_person: '联系人',
  contact_phone: '联系电话',
  supervisor_dept: '主管部门',
  qualification_level: '资质等级',
  registered_capital: '注册资金',
  performance_requirement: '业绩要求',
  personnel_requirement: '人员要求',
  equipment_requirement: '设备要求',
  other_requirements: '其他要求',
  technical_parameters: '技术参数',
  technical_standards: '技术标准',
  service_requirements: '服务要求',
  acceptance_criteria: '验收标准',
  mandatory_params: '强制性参数',
  evaluation_method: '评标方法',
  business_weight: '商务分权重',
  technical_weight: '技术分权重',
  price_weight: '价格分权重',
  scoring_items: '评分细则',
  substantive_requirements: '实质性要求',
  mandatory_conditions: '强制性条件',
  disqualification_clauses: '废标条款',
  amount: '金额',
  payment_method: '缴纳形式',
  deadline: '截止时间',
  refund_conditions: '退还条件',
  opening_time: '开标时间',
  opening_location: '开标地点',
  sealing_requirements: '密封要求',
  submission_method: '递交方式',
  submission_deadline: '投标截止时间',
  method: '评标方法',
  committee_composition: '委员会组成',
  evaluation_process: '评标流程',
  qualification_score: '资质评分',
  performance_score: '业绩评分',
  financial_score: '财务评分',
  reputation_score: '信誉评分',
  other_items: '其他评分项',
  payment_terms: '付款方式',
  breach_liability: '违约责任',
  warranty_period: '质保期',
  acceptance_standard: '验收标准',
  dispute_resolution: '争议解决',
  exclusivity_clauses: '排他性条款',
  biased_scoring: '倾向性评分',
  unreasonable_requirements: '不合理要求',
  potential_risks: '潜在风险',
  potential_competitors: '潜在竞争对手',
  market_pattern: '市场格局',
  competitive_advantages: '竞争优势',
  announcement_date: '公告日期',
  clarification_deadline: '答疑截止',
  bid_deadline: '投标截止',
  opening_date: '开标日期',
  contract_signing_date: '合同签订',
  buyer_contact_person: '采购人联系人',
  buyer_contact_info: '采购人联系方式',
  agency_contact_person: '代理机构联系人',
  agency_contact_info: '代理机构联系方式',
  technical_contact_person: '技术联系人',
  technical_contact_info: '技术联系方式',
  name: '名称',
  description: '描述',
  desc: '描述',
  score: '分数',
  type: '类型',
  risk_type: '风险类型',
  category: '类别',
  severity: '严重程度',
  level: '级别',
  title: '标题',
  topic: '主题',
  item: '评分项',
  module: '模块/设备',
  requirement: '具体要求',
  content: '内容',
  detail: '详细说明',
  value: '数值/结论',
  criteria: '评判标准',
  evidence_required: '所需证明材料',
  consequence: '不满足后果',
  analysis: '分析说明',
  suggestion: '应对建议',
  remark: '备注',
  note: '备注',
  clause: '条款号',
  clause_no: '条款号',
  clause_number: '条款号',
  other_fields: '其他信息',
  项目名称: '项目名称',
  项目编号: '项目编号',
  采购方式: '采购方式',
  预算金额: '预算金额',
  采购人: '采购人',
  项目概况: '项目概况',
  采购人人人人信息: '采购人信息',
  编号: '编号',
  procurementUnitName: '单位名称',
  procurementUnitAddress: '地址',
  contactPerson: '联系人',
  contactInformation: '联系电话',
  principalDepartment: '主管部门',
  bidBondAmount: '金额',
  bidBondPaymentForm: '缴纳形式',
  bidBondDeadline: '截止时间',
  bidBondRefundConditions: '退还条件',
  bidOpeningTime: '开标时间',
  bidOpeningLocation: '开标地点',
  sealingRequirements: '密封要求',
  submissionMethod: '递交方式',
  CA_certificate: 'CA证书',
  资质等级: '资质等级',
  注册资金: '注册资金',
  业绩要求: '业绩要求',
  人员要求: '人员要求',
  设备要求: '设备要求',
  评标方法: '评标方法',
  评标委员会组成: '委员会组成',
  评标流程: '评标流程',
  企业资质分: '资质评分',
  业绩分: '业绩评分',
  财务状况分: '财务评分',
  信誉分: '信誉评分',
  付款方式: '付款方式',
  违约责任: '违约责任',
  质保期: '质保期',
  争议解决方式: '争议解决',
  排他性条款: '排他性条款',
  倾向性评分: '倾向性评分',
  不合理要求: '不合理要求',
  潜在竞争对手: '潜在竞争对手',
  市场格局: '市场格局',
  竞争优势: '竞争优势',
  公告日期: '公告日期',
  合同签订日期: '合同签订',
  non_compliance_will_be_disqualified: '废标条款',
  evaluation细则: '评分细则',
  market_market_pattern: '市场格局',
  answer疑问截止_date: '答疑截止',
  procuring_entity_contact_person: '采购人联系人',
  procuring_entity_contact_info: '采购人联系方式',
};

const DIMENSION_META: Record<string, { label: string; icon: typeof BarChart3; color: string }> = {
  project_info: { label: '项目信息', icon: BookOpen, color: '#3b82f6' },
  buyer_info: { label: '甲方信息', icon: BookOpen, color: '#6366f1' },
  qualification: { label: '资格要求', icon: Shield, color: '#f59e0b' },
  technical: { label: '技术需求', icon: FileText, color: '#10b981' },
  scoring: { label: '评分细则', icon: BarChart3, color: '#ef4444' },
  disqualification: { label: '废标红线', icon: AlertCircle, color: '#dc2626' },
  deposit: { label: '保证金', icon: BookOpen, color: '#8b5cf6' },
  opening: { label: '开标要求', icon: BookOpen, color: '#0ea5e9' },
  evaluation: { label: '评标办法', icon: BarChart3, color: '#14b8a6' },
  commercial: { label: '商务评分', icon: BarChart3, color: '#f97316' },
  contract: { label: '合同条款', icon: BookOpen, color: '#64748b' },
  risk: { label: '风险提示', icon: AlertCircle, color: '#dc2626' },
  competition: { label: '竞争态势', icon: BarChart3, color: '#8b5cf6' },
  timeline: { label: '时间节点', icon: BookOpen, color: '#059669' },
  contacts: { label: '关键联系人', icon: BookOpen, color: '#0284c7' },
};

const DIMENSION_ORDER = Object.keys(DIMENSION_META);

export default function InterpretPage() {
  const navigate = useNavigate();
  const [files, setFiles] = useState<File[]>([]);
  const { currentProjectId, projects, refreshProjects } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const [currentStep, setCurrentStep] = useState<Step>('upload');
  const [loading, setLoading] = useState(false);
  const [documents, setDocuments] = useState<DocInfo[]>([]);
  const [parseResult, setParseResult] = useState<ParseResult | null>(null);
  const [interpretResult, setInterpretResult] = useState<InterpretResult | null>(null);

  // 工作台结构化数据状态
  const [dimensions, setDimensions] = useState<Record<string, unknown> | null>(null);
  const [keyPoints, setKeyPoints] = useState<TenderKeyPoints | null>(null);
  const [mandatoryData, setMandatoryData] = useState<Record<string, unknown> | null>(null);
  const [scoringMatrix, setScoringMatrix] = useState<ScoringMatrixData | null>(null);
  const [riskFlags, setRiskFlags] = useState<RiskAlertData | null>(null);

  // 工作台交互状态
  const [activeTab, setActiveTab] = useState<ResultTab>('key_points');
  const [searchQuery, setSearchQuery] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');
  const [mandatorySearch, setMandatorySearch] = useState('');
  const [mandatoryMarkerFilter, setMandatoryMarkerFilter] = useState<MandatoryMarkerFilter>('all');
  const [mandatorySectionFilter, setMandatorySectionFilter] = useState<MandatorySectionFilter>('all');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [kpLoading, setKpLoading] = useState(false);
  const [mandatoryLoading, setMandatoryLoading] = useState(false);
  const [matrixLoading, setMatrixLoading] = useState(false);
  const [riskLoading, setRiskLoading] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'markdown' | 'html' | null>(null);

  const [error, setError] = useState<string>('');
  const [notices, setNotices] = useState<string[]>([]);
  const [taskInfo, setTaskInfo] = useState<TaskInfo | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<{
    name: string;
    content: string;
    metadata: Record<string, unknown>;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);

  const pollCancelRef = useRef(false);
  const pollSessionRef = useRef(0);
  const restoreSeqRef = useRef(0);

  useEffect(() => {
    pollCancelRef.current = false;
    return () => {
      pollCancelRef.current = true;
    };
  }, []);

  const resetAnalysisStates = useCallback(() => {
    setDocuments([]);
    setParseResult(null);
    setInterpretResult(null);
    setDimensions(null);
    setKeyPoints(null);
    setMandatoryData(null);
    setScoringMatrix(null);
    setRiskFlags(null);
    setSearchQuery('');
    setQuickFilter('all');
    setMandatorySearch('');
    setMandatoryMarkerFilter('all');
    setMandatorySectionFilter('all');
    setSeverityFilter('all');
    setCollapsedSections({});
    setActiveTab('key_points');
    setError('');
    setNotices([]);
    setTaskInfo(null);
  }, []);

  const restoreProjectState = useCallback(async (projectId: string) => {
    const seq = ++restoreSeqRef.current;
    pollSessionRef.current += 1;
    setRestoring(true);
    setError('');
    setNotices([]);
    try {
      const res = await interpretApi.getAnalysis(projectId);
      if (seq !== restoreSeqRef.current) return;
      const data = res.data;

      if (data.has_documents) {
        const docRes = await interpretApi.listDocuments(projectId);
        if (seq !== restoreSeqRef.current) return;
        setDocuments(docRes.data.documents || []);
      } else {
        setDocuments([]);
      }

      const sections = Array.isArray(data.analysis?.sections) ? data.analysis.sections : [];
      const parsedObj: ParseResult | null = data.parse_info
        ? {
            project_id: projectId,
            text_length: data.parse_info.text_length || 0,
            tables_count: 0,
            sections_count: data.parse_info.sections_count ?? sections.length,
            sections,
            doc_metadata: data.parse_info.doc_metadata || {},
          }
        : null;

      // 在剥离内部键之前先提取持久化在 dimensions._mandatory_extract 中的全书深度扫描结果
      const rawMandatory = (data.analysis?.dimensions as Record<string, unknown> | null | undefined)
        ?._mandatory_extract;
      let restoredMandatory: Record<string, unknown> | null =
        rawMandatory && typeof rawMandatory === 'object' && !Array.isArray(rawMandatory)
          ? (rawMandatory as Record<string, unknown>)
          : null;

      // 兼容后端 /interpret/analysis 剥离 '_' 内部键的场景，通过专用端点回显持久化记录
      if (!restoredMandatory && (data.has_analysis || data.has_parsed)) {
        try {
          const maybeGetMandatory = (
            generateApi as {
              getMandatoryExtract?: (
                id: string,
              ) => Promise<{ data?: { success?: boolean; has_data?: boolean; data?: unknown } }>;
            }
          ).getMandatoryExtract;
          if (typeof maybeGetMandatory === 'function') {
            const mRes = await maybeGetMandatory(projectId);
            if (seq !== restoreSeqRef.current) return;
            const mPayload = mRes.data?.data;
            if (mRes.data?.has_data && mPayload && typeof mPayload === 'object' && !Array.isArray(mPayload)) {
              restoredMandatory = mPayload as Record<string, unknown>;
            }
          }
        } catch {
          /* 忽略旧后端或暂无深度扫描记录时的请求异常 */
        }
      }

      const cleanDims = stripInternalKeys(data.analysis?.dimensions);
      const kp = normalizeKeyPoints(data.analysis?.key_points);
      const sm = normalizeScoringMatrix(data.analysis?.scoring_matrix);
      const rf = normalizeRiskFlags(data.analysis?.risk_flags);

      const hasDims = Boolean(cleanDims && Object.keys(cleanDims).length > 0);
      const hasAnyAnalysis = Boolean((data.has_analysis && (hasDims || kp)) || hasDims || kp || restoredMandatory);

      if (hasAnyAnalysis) {
        setDimensions(cleanDims);
        setKeyPoints(kp);
        setMandatoryData(restoredMandatory);
        setScoringMatrix(sm);
        setRiskFlags(rf);
        setInterpretResult({
          success: true,
          data: {
            dimensions: cleanDims || undefined,
            key_points: kp,
            scoring_matrix: sm,
            risk_flags: rf,
          },
        });
        if (parsedObj) {
          setParseResult(parsedObj);
        }
        setActiveTab(kp || hasDims ? 'key_points' : 'mandatory');
        setCurrentStep('done');
      } else if (data.has_parsed) {
        setDimensions(null);
        setKeyPoints(null);
        setMandatoryData(null);
        setScoringMatrix(sm);
        setRiskFlags(rf);
        setInterpretResult(null);
        if (parsedObj) {
          setParseResult(parsedObj);
        }
        setCurrentStep('interpret');
      } else if (data.has_documents) {
        setDimensions(null);
        setKeyPoints(null);
        setMandatoryData(null);
        setScoringMatrix(null);
        setRiskFlags(null);
        setInterpretResult(null);
        setParseResult(null);
        setCurrentStep('parse');
      } else {
        setCurrentStep('upload');
        setParseResult(null);
        setInterpretResult(null);
        setDimensions(null);
        setKeyPoints(null);
        setMandatoryData(null);
        setScoringMatrix(null);
        setRiskFlags(null);
      }
    } catch {
      if (seq !== restoreSeqRef.current) return;
      setCurrentStep('upload');
      setParseResult(null);
      setInterpretResult(null);
      setDimensions(null);
      setKeyPoints(null);
      setMandatoryData(null);
      setScoringMatrix(null);
      setRiskFlags(null);
    } finally {
      if (seq === restoreSeqRef.current) {
        setRestoring(false);
      }
    }
  }, []);

  useEffect(() => {
    resetAnalysisStates();
    setCurrentStep('upload');
    setLoading(false);
    if (selectedProjectId) {
      void restoreProjectState(selectedProjectId);
    } else {
      restoreSeqRef.current += 1;
      pollSessionRef.current += 1;
      setRestoring(false);
    }
  }, [selectedProjectId, resetAnalysisStates, restoreProjectState]);

  const loadDocuments = async (projectId = selectedProjectId) => {
    if (!projectId) return;
    try {
      const res = await interpretApi.listDocuments(projectId);
      setDocuments(res.data.documents || []);
    } catch {
      /* ignore */
    }
  };

  const handleUpload = async () => {
    if (files.length === 0 || !selectedProjectId) return;
    setLoading(true);
    setError('');
    try {
      await interpretApi.upload(selectedProjectId, files);
      setFiles([]);
      await loadDocuments();
      void refreshProjects().catch(() => undefined);
      setCurrentStep('parse');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '上传失败'));
    } finally {
      setLoading(false);
    }
  };

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** 轮询后台任务直到完成/失败；返回 task.result，取消或切换项目时返回 null */
  const pollTask = async (taskId: string): Promise<unknown | null> => {
    const mySession = ++pollSessionRef.current;
    setTaskInfo({ progress: 0, message: '任务已提交，等待启动...' });
    let networkErrors = 0;
    // 最多轮询30分钟（2s x 900），覆盖大文件解析与全量深度解读
    for (let i = 0; i < 900; i++) {
      if (pollCancelRef.current || pollSessionRef.current !== mySession) return null;
      await sleep(2000);
      if (pollCancelRef.current || pollSessionRef.current !== mySession) return null;
      let t: {
        status: string;
        progress: number;
        progress_message: string;
        result: unknown;
        error: string | null;
      };
      try {
        const res = await interpretApi.getTask(taskId);
        if (pollCancelRef.current || pollSessionRef.current !== mySession) return null;
        t = res.data;
        networkErrors = 0;
      } catch {
        networkErrors += 1;
        if (networkErrors >= 5) {
          throw new Error('无法获取任务进度，请检查后端服务是否正常运行');
        }
        continue;
      }
      setTaskInfo({ progress: t.progress || 0, message: t.progress_message || '' });
      if (t.status === 'completed') return t.result;
      if (t.status === 'failed') throw new Error(t.error || '任务执行失败');
      if (t.status === 'cancelled') throw new Error('任务已取消');
    }
    throw new Error('任务执行超时，请稍后重试');
  };

  const handleParse = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    setNotices([]);
    try {
      const res = await interpretApi.parse(selectedProjectId);
      const result = (await pollTask(res.data.task_id)) as
        | (ParseResult & { success?: boolean; error?: string; warnings?: string[] })
        | null;
      if (result === null) return;
      await loadDocuments();
      if (result.success === false) {
        setError(result.error || '解析失败');
        return;
      }
      setParseResult(result);
      if (result.warnings && result.warnings.length > 0) {
        setNotices(result.warnings);
      }
      void refreshProjects().catch(() => undefined);
      setCurrentStep('interpret');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '解析失败'));
    } finally {
      setLoading(false);
      setTaskInfo(null);
    }
  };

  const handleInterpret = async () => {
    if (!selectedProjectId) return;
    setLoading(true);
    setError('');
    setNotices([]);
    try {
      const res = await interpretApi.interpret(selectedProjectId);
      const result = (await pollTask(res.data.task_id)) as InterpretResult | null;
      if (result === null) return;
      if (result.success === false) {
        setError(result.error || '解读失败');
        setCurrentStep('done');
        setInterpretResult({ success: false, error: result.error });
        return;
      }

      const payload = result.data || {};
      const payloadRawMandatory = (payload.dimensions as Record<string, unknown> | undefined)
        ?._mandatory_extract;
      if (
        payloadRawMandatory &&
        typeof payloadRawMandatory === 'object' &&
        !Array.isArray(payloadRawMandatory)
      ) {
        setMandatoryData(payloadRawMandatory as Record<string, unknown>);
      }
      const nextDims = stripInternalKeys(payload.dimensions);
      const nextKp = normalizeKeyPoints(payload.key_points);
      const nextSm = normalizeScoringMatrix(payload.scoring_matrix);
      const nextRf = normalizeRiskFlags(payload.risk_flags);

      if (nextDims) setDimensions(nextDims);
      if (nextKp) setKeyPoints(nextKp);
      if (nextSm) setScoringMatrix(nextSm);
      if (nextRf) setRiskFlags(nextRf);

      setInterpretResult({
        ...result,
        data: {
          ...payload,
          dimensions: nextDims ?? dimensions ?? undefined,
          key_points: nextKp ?? keyPoints,
          scoring_matrix: nextSm ?? scoringMatrix,
          risk_flags: nextRf ?? riskFlags,
        },
      });
      if (result.warnings && result.warnings.length > 0) {
        setNotices(result.warnings);
      }
      void refreshProjects().catch(() => undefined);
      setActiveTab('key_points');
      setCurrentStep('done');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '解读失败'));
    } finally {
      setLoading(false);
      setTaskInfo(null);
    }
  };

  const handleExtractKeyPoints = async () => {
    if (!selectedProjectId) return;
    setKpLoading(true);
    setError('');
    try {
      const res = await interpretApi.keyPoints(selectedProjectId);
      const body = res.data;
      if (body.success === false) {
        setError(body.error || '重点提炼失败');
        return;
      }
      const nextKp = normalizeKeyPoints(body.data);
      if (nextKp) {
        setKeyPoints(nextKp);
        setInterpretResult((prev) => ({
          success: true,
          warnings: body.warnings || prev?.warnings,
          data: {
            ...(prev?.data || {}),
            dimensions: dimensions || prev?.data?.dimensions,
            key_points: nextKp,
            scoring_matrix: scoringMatrix || prev?.data?.scoring_matrix,
            risk_flags: riskFlags || prev?.data?.risk_flags,
          },
        }));
        // 同步刷新一次 analysis，若后端自动补建了 scoring_matrix 或 risk_flags 可立即回显
        try {
          const syncRes = await interpretApi.getAnalysis(selectedProjectId);
          const syncAnalysis = syncRes.data.analysis;
          if (syncAnalysis) {
            const syncSm = normalizeScoringMatrix(syncAnalysis.scoring_matrix);
            const syncRf = normalizeRiskFlags(syncAnalysis.risk_flags);
            if (syncSm) setScoringMatrix(syncSm);
            if (syncRf) setRiskFlags(syncRf);
          }
        } catch {
          /* ignore silent sync error */
        }
        void refreshProjects().catch(() => undefined);
      }
      if (body.warnings && body.warnings.length > 0) {
        setNotices(body.warnings);
      }
      setActiveTab('key_points');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '重点提炼失败'));
    } finally {
      setKpLoading(false);
    }
  };

  const handleBuildScoringMatrix = async () => {
    if (!selectedProjectId) return;
    setMatrixLoading(true);
    setError('');
    try {
      const res = await interpretApi.scoringMatrix(selectedProjectId);
      const body = res.data;
      if (body.success === false) {
        setError(body.error || '构建评分矩阵失败');
        return;
      }
      const nextSm = normalizeScoringMatrix(body.data);
      if (nextSm) {
        setScoringMatrix(nextSm);
        setInterpretResult((prev) =>
          prev
            ? { ...prev, data: { ...(prev.data || {}), scoring_matrix: nextSm } }
            : prev,
        );
      } else {
        setError('未提取到有效评分项，请检查招标文件是否包含评分标准');
      }
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '重构评分矩阵失败'));
    } finally {
      setMatrixLoading(false);
    }
  };

  const handleRiskAlert = async () => {
    if (!selectedProjectId) return;
    setRiskLoading(true);
    setError('');
    try {
      const res = await interpretApi.riskAlert(selectedProjectId);
      const body = res.data;
      if (body.success === false) {
        setError(body.error || '风险扫描失败');
        return;
      }
      const nextRf = normalizeRiskFlags(body.data);
      if (nextRf) {
        setRiskFlags(nextRf);
        setSeverityFilter('all');
        setInterpretResult((prev) =>
          prev
            ? { ...prev, data: { ...(prev.data || {}), risk_flags: nextRf } }
            : prev,
        );
      }
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '全书深度风险扫描失败'));
    } finally {
      setRiskLoading(false);
    }
  };

  const handleExtractMandatory = async () => {
    if (!selectedProjectId) return;
    setMandatoryLoading(true);
    setError('');
    try {
      const res = await generateApi.mandatoryExtract(selectedProjectId);
      const body = res.data as {
        success?: boolean;
        data?: Record<string, unknown> | null;
        error?: string;
        warnings?: string[];
      };
      if (body?.success === false) {
        setError(body.error || '全书 ★/▲ 深度扫描核验失败');
        return;
      }
      const payload =
        body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
          ? body.data
          : body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : null;
      if (payload) {
        setMandatoryData(payload);
        setMandatoryMarkerFilter('all');
        setMandatorySectionFilter('all');
      } else {
        setError('未识别到有效实质性要求数据，请确认招标文件已正确解析');
      }
      if (Array.isArray(body?.warnings) && body.warnings.length > 0) {
        setNotices(body.warnings);
      }
      setActiveTab('mandatory');
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '全书 ★/▲ 深度扫描核验失败'));
    } finally {
      setMandatoryLoading(false);
    }
  };

  const handleExport = async (format: 'markdown' | 'html') => {
    if (!selectedProjectId) return;
    setExportingFormat(format);
    setError('');
    try {
      const res = await interpretApi.exportReport(selectedProjectId, format);
      const mimeType =
        format === 'html' ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8';
      const blob =
        res.data instanceof Blob ? res.data : new Blob([res.data], { type: mimeType });
      const url = window.URL.createObjectURL(blob);
      const proj = projects.find((p) => p.id === selectedProjectId);
      const safeName = (proj?.name || '招标项目').replace(/[\\/:*?"<>|\s]+/g, '_');
      const ext = format === 'html' ? 'html' : 'md';
      const link = document.createElement('a');
      link.href = url;
      link.download = `${safeName}_招标重点解读报告.${ext}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    } catch (e: unknown) {
      // responseType: 'blob' 时后端报错的 JSON detail 在 Blob 里
      let detailMsg = '';
      const errRespData = (e as { response?: { data?: unknown } })?.response?.data;
      if (errRespData instanceof Blob) {
        try {
          const text = await errRespData.text();
          const parsed = JSON.parse(text) as { detail?: string };
          if (parsed?.detail) detailMsg = parsed.detail;
        } catch {
          /* ignore */
        }
      }
      setError(detailMsg || getApiErrorMessage(e, '导出报告失败'));
    } finally {
      setExportingFormat(null);
    }
  };

  const hasInterpretResult = Boolean(interpretResult);
  const hasParsedDocs = Boolean(parseResult || documents.some((d) => d.parsed));

  // 根据项目已有数据计算可访问的最高步骤，确保完成后查看前面步骤仍可随时返回「完成」页
  const maxReachableStepIndex = useMemo(() => {
    if (hasInterpretResult) return 3;
    if (hasParsedDocs) return 2;
    if (documents.length > 0) return 1;
    return 0;
  }, [hasInterpretResult, hasParsedDocs, documents.length]);

  const isStepCompleted = useCallback(
    (stepKey: Step) => {
      switch (stepKey) {
        case 'upload':
          return documents.length > 0 || hasParsedDocs || hasInterpretResult;
        case 'parse':
          return hasParsedDocs || hasInterpretResult;
        case 'interpret':
          return Boolean(interpretResult?.success);
        case 'done':
          return Boolean(interpretResult?.success);
        default:
          return false;
      }
    },
    [documents.length, hasParsedDocs, hasInterpretResult, interpretResult?.success],
  );

  const goToStep = (step: Step) => {
    if (loading || restoring) return;
    const stepOrder: Step[] = ['upload', 'parse', 'interpret', 'done'];
    const currentIdx = stepOrder.indexOf(currentStep);
    const targetIdx = stepOrder.indexOf(step);
    const reachableMax = Math.max(currentIdx, maxReachableStepIndex);
    if (targetIdx >= 0 && targetIdx !== currentIdx && targetIdx <= reachableMax) {
      setCurrentStep(step);
      setError('');
    }
  };

  const handlePreviewDoc = async (docId: string, docName: string) => {
    try {
      const res = await interpretApi.getDocument(docId);
      const data = res.data;
      setPreviewDoc({
        name: docName,
        content: data.parsed_content || '（文件尚未解析，请先执行解析步骤）',
        metadata: data.doc_metadata || {},
      });
    } catch {
      setPreviewDoc({ name: docName, content: '加载失败', metadata: {} });
    }
  };

  const toggleSection = (key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const setAllSectionsCollapsed = (collapsed: boolean) => {
    const next: Record<string, boolean> = {};
    for (const sec of KP_SECTIONS) {
      next[sec.key] = collapsed;
    }
    setCollapsedSections(next);
  };

  const jumpToKpSection = (key: KpSectionKey) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: false }));
    setTimeout(() => {
      document.getElementById(`kp-sec-${key}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    }, 30);
  };

  const effectiveScoringMatrix = useMemo(
    () => scoringMatrix || deriveMatrixFromKeyPoints(keyPoints),
    [scoringMatrix, keyPoints],
  );

  const effectiveRiskData = useMemo(
    () => riskFlags || deriveRisksFromKeyPoints(keyPoints),
    [riskFlags, keyPoints],
  );

  const effectiveMandatory = useMemo(
    () =>
      normalizeMandatoryData(mandatoryData, effectiveScoringMatrix, keyPoints, dimensions) ||
      deriveMandatoryFromKeyPoints(keyPoints, effectiveScoringMatrix, dimensions),
    [mandatoryData, effectiveScoringMatrix, keyPoints, dimensions],
  );

  const filteredMandatory = useMemo(() => {
    if (!effectiveMandatory) {
      return {
        mandatory_params: [] as NormalizedMandatoryParam[],
        disqualification_clauses: [] as NormalizedDisqualificationClause[],
        hard_qualifications: [] as NormalizedHardQualification[],
        commercial_redlines: [] as NormalizedCommercialRedline[],
        totalMatches: 0,
      };
    }

    const kw = mandatorySearch.trim();
    const showParams = mandatorySectionFilter === 'all' || mandatorySectionFilter === 'params';
    const showDisq = mandatorySectionFilter === 'all' || mandatorySectionFilter === 'disqualification';
    const showQuals = mandatorySectionFilter === 'all' || mandatorySectionFilter === 'qualifications';
    const showComm = mandatorySectionFilter === 'all' || mandatorySectionFilter === 'commercial';

    const mandatory_params = showParams
      ? effectiveMandatory.mandatory_params.filter((item) => {
          if (mandatoryMarkerFilter !== 'all' && item.kind !== mandatoryMarkerFilter) {
            return false;
          }
          return matchesSearch(kw, [
            item.id,
            item.marker,
            item.module,
            item.content,
            item.clause_no,
            item.evidence_required,
            item.source_quote,
          ]);
        })
      : [];

    const disqualification_clauses = showDisq
      ? effectiveMandatory.disqualification_clauses.filter((item) =>
          matchesSearch(kw, [item.id, item.content, item.clause_no, item.consequence, item.severity]),
        )
      : [];

    const hard_qualifications = showQuals
      ? effectiveMandatory.hard_qualifications.filter((item) =>
          matchesSearch(kw, [item.id, item.type, item.content, item.clause_no, item.evidence_required]),
        )
      : [];

    const commercial_redlines = showComm
      ? effectiveMandatory.commercial_redlines.filter((item) =>
          matchesSearch(kw, [item.id, item.topic, item.value, item.detail, item.clause_no]),
        )
      : [];

    return {
      mandatory_params,
      disqualification_clauses,
      hard_qualifications,
      commercial_redlines,
      totalMatches:
        mandatory_params.length +
        disqualification_clauses.length +
        hard_qualifications.length +
        commercial_redlines.length,
    };
  }, [effectiveMandatory, mandatorySearch, mandatoryMarkerFilter, mandatorySectionFilter]);

  // Tab 1 实时搜索 + 快捷筛选计算
  const filteredKeyPoints = useMemo(() => {
    if (!keyPoints) {
      return {
        mandatory_technical: [] as MandatoryTechnicalPoint[],
        qualification_redlines: [] as QualificationRedlinePoint[],
        scoring_points: [] as ScoringKeyPoint[],
        commercial_contract: [] as CommercialContractPoint[],
        submission_format: [] as SubmissionFormatPoint[],
        risk_clarification: [] as RiskClarificationPoint[],
        totalMatches: 0,
      };
    }

    const kw = searchQuery.trim();

    const mandatory_technical = keyPoints.mandatory_technical.filter((item) => {
      if (quickFilter === 'star' && item.level !== 'star' && !item.marker?.includes('★')) {
        return false;
      }
      if (quickFilter === 'triangle' && item.level !== 'triangle' && !item.marker?.includes('▲')) {
        return false;
      }
      if (quickFilter === 'redline' && item.level !== 'star' && !item.marker?.includes('★')) {
        return false;
      }
      if (quickFilter === 'evidence' && !item.evidence_required?.trim()) {
        return false;
      }
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.module,
        item.requirement,
        item.marker,
        item.evidence_required,
        item.source_quote,
      ]);
    });

    const qualification_redlines = keyPoints.qualification_redlines.filter((item) => {
      if (quickFilter === 'star' || quickFilter === 'triangle') return false;
      if (quickFilter === 'redline' && !item.is_disqualification) return false;
      if (quickFilter === 'evidence' && !item.evidence_required?.trim()) return false;
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.category,
        item.requirement,
        item.evidence_required,
        item.consequence,
      ]);
    });

    const scoring_points = keyPoints.scoring_points.filter((item) => {
      if (quickFilter === 'star' || quickFilter === 'triangle' || quickFilter === 'redline') {
        return false;
      }
      if (quickFilter === 'evidence' && !item.evidence_or_focus?.trim()) return false;
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.category,
        item.item,
        item.score,
        item.full_score_criteria,
        item.evidence_or_focus,
        item.suggested_section,
      ]);
    });

    const commercial_contract = keyPoints.commercial_contract.filter((item) => {
      if (quickFilter === 'star' || quickFilter === 'triangle' || quickFilter === 'evidence') {
        return false;
      }
      if (quickFilter === 'redline' && !item.is_redline) return false;
      return matchesSearch(kw, [item.id, item.clause_no, item.topic, item.value, item.detail]);
    });

    const submission_format = keyPoints.submission_format.filter((item) => {
      if (quickFilter !== 'all') return false;
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.topic,
        item.requirement,
        item.deadline_or_location,
      ]);
    });

    const risk_clarification = keyPoints.risk_clarification.filter((item) => {
      if (quickFilter === 'star' || quickFilter === 'triangle' || quickFilter === 'evidence') {
        return false;
      }
      if (quickFilter === 'redline' && item.severity !== 'critical' && item.severity !== 'high') {
        return false;
      }
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.category,
        item.severity,
        item.clause_content,
        item.analysis,
        item.action_suggestion,
      ]);
    });

    return {
      mandatory_technical,
      qualification_redlines,
      scoring_points,
      commercial_contract,
      submission_format,
      risk_clarification,
      totalMatches:
        mandatory_technical.length +
        qualification_redlines.length +
        scoring_points.length +
        commercial_contract.length +
        submission_format.length +
        risk_clarification.length,
    };
  }, [keyPoints, searchQuery, quickFilter]);

  const kpSectionCounts: Record<KpSectionKey, number> = {
    mandatory_technical: filteredKeyPoints.mandatory_technical.length,
    qualification_redlines: filteredKeyPoints.qualification_redlines.length,
    scoring_points: filteredKeyPoints.scoring_points.length,
    commercial_contract: filteredKeyPoints.commercial_contract.length,
    submission_format: filteredKeyPoints.submission_format.length,
    risk_clarification: filteredKeyPoints.risk_clarification.length,
  };

  const scoringCategoryTotals = useMemo(() => {
    if (!keyPoints?.scoring_points?.length) return [] as Array<[string, number]>;
    const map = new Map<string, number>();
    for (const sp of keyPoints.scoring_points) {
      const cat = sp.category || '其他';
      map.set(cat, Math.round(((map.get(cat) || 0) + (Number(sp.score) || 0)) * 100) / 100);
    }
    return Array.from(map.entries());
  }, [keyPoints]);

  const stepIndex = STEP_CONFIG.findIndex((s) => s.key === currentStep);

  // 顶部 6 张核心 KPI 指标（优先使用 keyPoints.summary，旧项目自动回退）
  const kpiMetrics = useMemo(() => {
    const s = keyPoints?.summary;
    const matrixCount = effectiveScoringMatrix?.rows.length || 0;
    const matrixScore = effectiveScoringMatrix?.total_score || 0;
    const riskHighFallback =
      (effectiveRiskData?.by_severity?.critical || 0) + (effectiveRiskData?.by_severity?.high || 0);

    return {
      totalPoints: s ? s.total_points : null,
      starCount: s ? s.star_mandatory_count : effectiveMandatory ? effectiveMandatory.starCount : null,
      triangleCount: s ? s.triangle_important_count : effectiveMandatory ? effectiveMandatory.triangleCount : null,
      disqCount: s
        ? s.disqualification_count
        : effectiveMandatory
          ? effectiveMandatory.disqualification_clauses.length
          : null,
      qualTotalCount: keyPoints
        ? keyPoints.qualification_redlines.length
        : effectiveMandatory
          ? effectiveMandatory.hard_qualifications.length
          : null,
      scoringCount: s ? s.scoring_items_count : matrixCount,
      scoringTotal: s ? s.total_score : matrixScore,
      highRiskCount: s ? s.high_risk_count : riskHighFallback,
    };
  }, [keyPoints, effectiveMandatory, effectiveScoringMatrix, effectiveRiskData]);

  const dimensionCount = useMemo(() => {
    if (!dimensions) return 0;
    return Object.entries(dimensions).filter(([, val]) => {
      if (!val || typeof val !== 'object') return false;
      if ('error' in (val as Record<string, unknown>)) return false;
      return Object.values(val as Record<string, unknown>).some((v) => v !== null && v !== undefined);
    }).length;
  }, [dimensions]);

  const renderValue = (value: unknown): React.ReactNode => {
    if (value === null || value === undefined) {
      return <span style={{ color: 'var(--color-text-muted)', fontStyle: 'italic' }}>未提及</span>;
    }
    if (typeof value === 'string') {
      return <span>{value}</span>;
    }
    if (typeof value === 'number') {
      return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{value}</span>;
    }
    if (typeof value === 'boolean') {
      return <span>{value ? '是' : '否'}</span>;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return <span style={{ color: 'var(--color-text-muted)', fontStyle: 'italic' }}>无</span>;
      }
      if (typeof value[0] === 'string') {
        return (
          <ul style={{ margin: 0, paddingLeft: '18px', lineHeight: 1.65 }}>
            {value.map((item, i) => (
              <li key={i}>{String(item)}</li>
            ))}
          </ul>
        );
      }
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {value.map((item, i) => (
            <div
              key={i}
              style={{
                background: 'var(--color-surface-subtle)',
                padding: '8px 11px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--color-border)',
                fontSize: '12.5px',
                lineHeight: 1.55,
              }}
            >
              {typeof item === 'object' && item !== null ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
                  {Object.entries(item as Record<string, unknown>).map(([k, v]) => (
                    <span key={k}>
                      <strong style={{ color: 'var(--color-text-secondary)', fontWeight: 600 }}>
                        {FIELD_LABELS[k] || k}：
                      </strong>
                      {v === null || v === undefined ? (
                        <span style={{ color: 'var(--color-text-muted)' }}>-</span>
                      ) : typeof v === 'object' ? (
                        renderValue(v)
                      ) : typeof v === 'boolean' ? (
                        v ? '是' : '否'
                      ) : (
                        String(v)
                      )}
                    </span>
                  ))}
                </div>
              ) : (
                String(item)
              )}
            </div>
          ))}
        </div>
      );
    }
    if (typeof value === 'object') {
      return renderDimensionFields(value as Record<string, unknown>);
    }
    return <span>{String(value)}</span>;
  };

  const renderDimensionFields = (fields: Record<string, unknown>) => (
    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', lineHeight: 1.6 }}>
      <tbody>
        {Object.entries(fields)
          .filter(([k]) => !k.startsWith('_'))
          .map(([key, value]) => (
            <tr key={key} style={{ borderBottom: '1px solid var(--color-surface-muted)' }}>
              <td
                style={{
                  padding: '9px 14px',
                  color: 'var(--color-text-secondary)',
                  fontWeight: 500,
                  whiteSpace: 'nowrap',
                  verticalAlign: 'top',
                  width: '136px',
                }}
              >
                {FIELD_LABELS[key] || key}
              </td>
              <td style={{ padding: '9px 14px', color: 'var(--color-text)', verticalAlign: 'top' }}>
                {renderValue(value)}
              </td>
            </tr>
          ))}
      </tbody>
    </table>
  );

  const renderDimensionsTab = () => {
    const rawJsonSection = (
      <details style={{ marginTop: '18px' }}>
        <summary
          style={{
            cursor: 'pointer',
            fontSize: '13px',
            color: 'var(--color-text-secondary)',
            padding: '6px 0',
            fontWeight: 500,
            userSelect: 'none',
          }}
        >
          查看完整原始 JSON 数据
        </summary>
        <CopyableJson
          data={{
            dimensions,
            key_points: keyPoints,
            mandatory_extract: mandatoryData,
            scoring_matrix: scoringMatrix,
            risk_flags: riskFlags,
          }}
          maxheight="420px"
        />
      </details>
    );

    if (!dimensions || Object.keys(dimensions).length === 0) {
      return (
        <div>
          <div
            className="bm-empty"
            style={{
              background: 'var(--color-surface-subtle)',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <BookOpen size={30} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              暂无 15 维度全景数据
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.6 }}>
              点击上方「重新全量解读」即可同步生成 15 维度结构化信息与 6 大类重点提炼。
            </p>
          </div>
          {rawJsonSection}
        </div>
      );
    }

    const orderedKeys = [
      ...DIMENSION_ORDER.filter((k) => k in dimensions),
      ...Object.keys(dimensions).filter((k) => !k.startsWith('_') && !DIMENSION_ORDER.includes(k)),
    ];

    return (
      <div>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(420px, 1fr))',
            gap: '14px',
          }}
        >
          {orderedKeys.map((key) => {
            const value = dimensions[key];
            const meta = DIMENSION_META[key] || { label: key, icon: FileText, color: '#64748b' };
            const Icon = meta.icon;
            const hasError = !!(
              value &&
              typeof value === 'object' &&
              'error' in (value as Record<string, unknown>)
            );
            const hasData = !!(
              value &&
              typeof value === 'object' &&
              !hasError &&
              Object.values(value as Record<string, unknown>).some(
                (v) => v !== null && v !== undefined,
              )
            );

            return (
              <div
                key={key}
                className="bm-card"
                style={{
                  overflow: 'hidden',
                  borderColor: hasError ? 'var(--color-danger-border)' : 'var(--color-border)',
                }}
              >
                <div
                  style={{
                    padding: '11px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    background: 'var(--color-surface)',
                    borderLeft: `3px solid ${hasError ? 'var(--color-danger)' : meta.color}`,
                    borderBottom: '1px solid var(--color-border)',
                  }}
                >
                  <Icon size={15} color={hasError ? 'var(--color-danger)' : meta.color} />
                  <span style={{ fontWeight: 600, fontSize: '14px', color: 'var(--color-text)' }}>
                    {meta.label}
                  </span>
                  {!hasData && !hasError && (
                    <span className="bm-badge bm-badge-neutral" style={{ marginLeft: 'auto' }}>
                      暂无数据
                    </span>
                  )}
                  {hasError && (
                    <span className="bm-badge bm-badge-danger" style={{ marginLeft: 'auto' }}>
                      解读失败
                    </span>
                  )}
                </div>
                <div style={{ padding: '4px 0' }}>
                  {hasError ? (
                    <div
                      style={{
                        padding: '12px 14px',
                        fontSize: '13px',
                        lineHeight: 1.6,
                        color: 'var(--color-danger)',
                      }}
                    >
                      {String((value as Record<string, unknown>).error)}
                    </div>
                  ) : hasData ? (
                    renderDimensionFields(value as Record<string, unknown>)
                  ) : (
                    <div
                      style={{
                        padding: '18px 16px',
                        textAlign: 'center',
                        fontSize: '13px',
                        color: 'var(--color-text-muted)',
                      }}
                    >
                      文件中未提取到相关信息
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {rawJsonSection}
      </div>
    );
  };

  const renderSectionCard = (
    key: KpSectionKey,
    title: string,
    subtitle: string,
    count: number,
    accentColor: string,
    badgeClass: string,
    icon: React.ReactNode,
    body: React.ReactNode,
    extraHeader?: React.ReactNode,
  ) => {
    const isCollapsed = Boolean(collapsedSections[key]);
    const isFiltering = quickFilter !== 'all' || searchQuery.trim() !== '';
    if (isFiltering && count === 0) {
      return null;
    }

    return (
      <section
        id={`kp-sec-${key}`}
        key={key}
        className="bm-card"
        style={{
          overflow: 'hidden',
          marginBottom: '14px',
        }}
      >
        <div
          role="button"
          tabIndex={0}
          aria-expanded={!isCollapsed}
          onClick={() => toggleSection(key)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleSection(key);
            }
          }}
          style={{
            padding: '12px 16px',
            background: 'var(--color-surface)',
            borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)',
            borderLeft: `3px solid ${accentColor}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            cursor: 'pointer',
            userSelect: 'none',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {isCollapsed ? (
              <ChevronRight size={15} color="var(--color-text-secondary)" />
            ) : (
              <ChevronDown size={15} color="var(--color-text-secondary)" />
            )}
            {icon}
            <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>{title}</span>
            <span className={badgeClass} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {count} 条
            </span>
            <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>{subtitle}</span>
          </div>
          {extraHeader && (
            <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {extraHeader}
            </div>
          )}
        </div>
        {!isCollapsed && (
          <div>
            {count === 0 ? (
              <div
                style={{
                  padding: '22px 16px',
                  textAlign: 'center',
                  fontSize: '13px',
                  color: 'var(--color-text-muted)',
                }}
              >
                招标文件中未识别到此类具体条款
              </div>
            ) : (
              body
            )}
          </div>
        )}
      </section>
    );
  };

  const renderKeyPointsTab = () => {
    if (!keyPoints) {
      return (
        <div
          className="bm-empty"
          style={{
            padding: '44px 24px',
            borderRadius: 'var(--radius-lg)',
            border: '1px dashed var(--color-border-strong)',
            background: 'var(--color-surface-subtle)',
          }}
        >
          <div
            style={{
              width: '48px',
              height: '48px',
              borderRadius: '12px',
              background: 'var(--color-primary-light)',
              border: '1px solid var(--color-primary-border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '14px',
            }}
          >
            <Sparkles size={22} color="var(--color-primary)" />
          </div>
          <h3 style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text)', marginBottom: '8px' }}>
            尚未生成「6 大类招标重点提炼」
          </h3>
          <p
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              maxWidth: '560px',
              margin: '0 auto 20px',
              lineHeight: 1.65,
            }}
          >
            系统将对全书招标文本执行确定性扫描与主题深挖，不漏提任何一条{' '}
            <strong style={{ color: 'var(--color-danger)' }}>★ 实质性废标参数</strong>、
            <strong style={{ color: 'var(--color-warning-hover)' }}>▲ 重要参数</strong>
            、资格红线、评分细则、商务合同硬指标、签署递交要求与排他风险点。
          </p>
          <button
            type="button"
            onClick={handleExtractKeyPoints}
            disabled={kpLoading || loading}
            className="bm-btn bm-btn-primary bm-btn-lg"
          >
            {kpLoading ? (
              <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Sparkles size={16} />
            )}
            <span>{kpLoading ? '正在全书提炼 6 大类具体要点（约需 30-90 秒）...' : '立即提炼 6 大类具体要点'}</span>
          </button>
          {dimensions && (
            <div style={{ marginTop: '14px', fontSize: '12px', color: 'var(--color-text-secondary)' }}>
              您也可以先切换至「15维度全景」查看历史已解读的基础维度信息
            </div>
          )}
        </div>
      );
    }

    const quickFilterOptions: Array<{
      key: QuickFilter;
      label: string;
      count?: number;
    }> = [
      { key: 'all', label: '全部', count: keyPoints.summary.total_points },
      { key: 'star', label: '★ 实质性废标', count: keyPoints.summary.star_mandatory_count },
      { key: 'triangle', label: '▲ 重要参数', count: keyPoints.summary.triangle_important_count },
      { key: 'redline', label: '红线/高风险' },
      { key: 'evidence', label: '需提供佐证材料' },
    ];

    const isFiltered = searchQuery.trim() !== '' || quickFilter !== 'all';

    return (
      <div>
        {/* 搜索 + 快捷筛选 + 锚点跳转工具条 */}
        <div
          style={{
            background: 'var(--color-surface-subtle)',
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            padding: '12px 14px',
            marginBottom: '16px',
          }}
        >
          <div className="bm-filter-bar" style={{ justifyContent: 'space-between', marginBottom: '10px' }}>
            <div className="bm-search-box" style={{ flex: '1 1 280px', minWidth: '220px' }}>
              <span className="bm-search-icon">
                <Search size={14} />
              </span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="按条款号、设备模块、参数指标、证明材料或风险内容实时过滤..."
                className="bm-input bm-input-sm"
                style={{
                  background: 'var(--color-surface)',
                  paddingRight: searchQuery ? '30px' : '12px',
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  title="清空搜索"
                  aria-label="清空搜索"
                  style={{
                    position: 'absolute',
                    right: '7px',
                    background: 'transparent',
                    border: 'none',
                    cursor: 'pointer',
                    color: 'var(--color-text-muted)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px',
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <div className="bm-segmented" role="tablist" aria-label="快捷筛选">
              {quickFilterOptions.map((opt) => {
                const active = quickFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setQuickFilter(opt.key)}
                    className={`bm-segmented-item${active ? ' is-active' : ''}`}
                    style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                  >
                    <span>{opt.label}</span>
                    {opt.count !== undefined && <span className="bm-tab-count">{opt.count}</span>}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className="bm-toolbar"
            style={{
              paddingTop: '10px',
              borderTop: '1px solid var(--color-border)',
            }}
          >
            <div className="bm-filter-bar" style={{ gap: '6px' }}>
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
                分类跳转：
              </span>
              {KP_SECTIONS.map((sec) => {
                const cnt = kpSectionCounts[sec.key];
                const disabled = isFiltered && cnt === 0;
                return (
                  <button
                    key={sec.key}
                    type="button"
                    onClick={() => !disabled && jumpToKpSection(sec.key)}
                    disabled={disabled}
                    className="bm-quick-chip"
                    style={{
                      height: '26px',
                      padding: '0 9px',
                      fontSize: '12px',
                      gap: '6px',
                      borderRadius: 'var(--radius-sm)',
                      opacity: disabled ? 0.5 : 1,
                      cursor: disabled ? 'default' : 'pointer',
                    }}
                  >
                    <span
                      style={{
                        width: '6px',
                        height: '6px',
                        borderRadius: '50%',
                        background: disabled ? 'var(--color-border-strong)' : sec.color,
                        flexShrink: 0,
                      }}
                    />
                    <span>{sec.shortLabel}</span>
                    <span
                      style={{
                        fontSize: '12px',
                        color: disabled ? 'var(--color-text-muted)' : 'var(--color-text-secondary)',
                        fontWeight: 600,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {cnt}
                    </span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              {isFiltered && (
                <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginRight: '4px' }}>
                  命中 <strong style={{ color: 'var(--color-text)' }}>{filteredKeyPoints.totalMatches}</strong> 条
                </span>
              )}
              <button
                type="button"
                onClick={() => setAllSectionsCollapsed(false)}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                全部展开
              </button>
              <button
                type="button"
                onClick={() => setAllSectionsCollapsed(true)}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                全部折叠
              </button>
            </div>
          </div>
        </div>

        {/* 搜索/筛选零命中提示 */}
        {isFiltered && filteredKeyPoints.totalMatches === 0 && (
          <div
            className="bm-empty"
            style={{
              background: 'var(--color-surface-subtle)',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--color-border-strong)',
              marginBottom: '16px',
            }}
          >
            <Search size={26} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              未匹配到符合条件的要点条目
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
              当前关键词「{searchQuery || '无'}」或筛选标签下无记录，可重置筛选查看全部 {keyPoints.summary.total_points}{' '}
              条要点。
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setQuickFilter('all');
              }}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              重置筛选条件
            </button>
          </div>
        )}

        {/* 1. ★/▲ 技术与服务具体参数 */}
        {renderSectionCard(
          'mandatory_technical',
          '一、★/▲ 技术与服务具体参数',
          '带 ★ 实质性要求负偏离将直接废标，▲ 重要指标需重点应答并备齐佐证',
          filteredKeyPoints.mandatory_technical.length,
          'var(--color-danger)',
          'bm-badge bm-badge-danger',
          <Star size={15} color="var(--color-danger)" />,
          <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '150px' }}>条款号 / 级别</th>
                  <th style={{ width: '150px' }}>所属模块</th>
                  <th>具体参数与指标要求</th>
                  <th style={{ width: '220px' }}>所需检测报告 / 佐证材料</th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.mandatory_technical.map((item, idx) => {
                  const isStar = item.level === 'star' || item.marker?.includes('★');
                  const isTriangle = !isStar && (item.level === 'triangle' || item.marker?.includes('▲'));
                  const leftAccent = isStar
                    ? 'var(--color-danger)'
                    : isTriangle
                      ? 'var(--color-warning)'
                      : 'transparent';
                  return (
                    <tr key={item.id || idx}>
                      <td
                        style={{
                          verticalAlign: 'top',
                          borderLeft: `3px solid ${leftAccent}`,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                          <span
                            className={`bm-badge ${
                              isStar ? 'bm-badge-danger' : isTriangle ? 'bm-badge-warning' : 'bm-badge-neutral'
                            }`}
                          >
                            {isStar ? '★ 实质性废标' : isTriangle ? '▲ 重要参数' : '一般参数'}
                          </span>
                          {item.clause_no && (
                            <span
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                fontFamily: 'var(--font-mono)',
                              }}
                            >
                              {item.clause_no}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        <span
                          className="bm-badge bm-badge-neutral"
                          style={{
                            height: 'auto',
                            padding: '3px 8px',
                            borderRadius: 'var(--radius-sm)',
                            whiteSpace: 'normal',
                            lineHeight: 1.4,
                            color: 'var(--color-text-body)',
                          }}
                        >
                          {item.module || '通用技术要求'}
                        </span>
                      </td>
                      <td
                        style={{
                          verticalAlign: 'top',
                          color: 'var(--color-text)',
                          fontSize: '13px',
                          lineHeight: 1.6,
                        }}
                      >
                        <div>{item.requirement}</div>
                        {item.source_quote &&
                          item.source_quote.trim() &&
                          item.source_quote.trim() !== item.requirement.trim() && (
                            <div
                              style={{
                                marginTop: '8px',
                                padding: '6px 10px',
                                borderLeft: '3px solid var(--color-border-strong)',
                                background: 'var(--color-surface-subtle)',
                                fontSize: '12px',
                                lineHeight: 1.55,
                                color: 'var(--color-text-secondary)',
                                borderRadius: '0 var(--radius-sm) var(--radius-sm) 0',
                              }}
                            >
                              原文摘录：{item.source_quote}
                            </div>
                          )}
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        {item.evidence_required && item.evidence_required.trim() ? (
                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'flex-start',
                              gap: '6px',
                              padding: '6px 10px',
                              borderRadius: 'var(--radius-sm)',
                              background: 'var(--color-surface-subtle)',
                              border: '1px solid var(--color-border)',
                              borderLeft: '2.5px solid var(--color-primary)',
                              color: 'var(--color-text-body)',
                              fontSize: '12px',
                              lineHeight: 1.55,
                            }}
                          >
                            <FileCheck
                              size={14}
                              color="var(--color-primary)"
                              style={{ flexShrink: 0, marginTop: '2px' }}
                            />
                            <span>{item.evidence_required}</span>
                          </div>
                        ) : (
                          <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>无特殊证明要求</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>,
        )}

        {/* 2. 废标红线与资格门槛 */}
        {renderSectionCard(
          'qualification_redlines',
          '二、废标红线与资格门槛',
          '资格预审/符合性审查硬性条件，缺失或无效将直接导致资格不通过/废标',
          filteredKeyPoints.qualification_redlines.length,
          'var(--color-danger)',
          'bm-badge bm-badge-danger',
          <ShieldAlert size={15} color="var(--color-danger)" />,
          <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '170px' }}>类别 / 红线标识</th>
                  <th>资格门槛与红线要求</th>
                  <th style={{ width: '220px' }}>须提供证书 / 业绩 / 佐证</th>
                  <th style={{ width: '165px' }}>不满足后果</th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.qualification_redlines.map((item, idx) => (
                  <tr key={item.id || idx}>
                    <td
                      style={{
                        verticalAlign: 'top',
                        borderLeft: `3px solid ${item.is_disqualification ? 'var(--color-danger)' : 'transparent'}`,
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                        <span
                          className="bm-badge bm-badge-neutral"
                          style={{
                            height: 'auto',
                            padding: '3px 8px',
                            borderRadius: 'var(--radius-sm)',
                            whiteSpace: 'normal',
                            lineHeight: 1.4,
                            color: 'var(--color-text-body)',
                          }}
                        >
                          {item.category || '资格要求'}
                        </span>
                        {item.is_disqualification && (
                          <span className="bm-badge bm-badge-danger">
                            <AlertCircle size={12} />
                            <span>废标红线</span>
                          </span>
                        )}
                        {item.clause_no && (
                          <span
                            style={{
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              fontFamily: 'var(--font-mono)',
                            }}
                          >
                            {item.clause_no}
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      style={{
                        verticalAlign: 'top',
                        color: 'var(--color-text)',
                        fontSize: '13px',
                        lineHeight: 1.6,
                      }}
                    >
                      {item.requirement}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      {item.evidence_required && item.evidence_required.trim() ? (
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'flex-start',
                            gap: '6px',
                            padding: '6px 10px',
                            borderRadius: 'var(--radius-sm)',
                            background: 'var(--color-surface-subtle)',
                            border: '1px solid var(--color-border)',
                            borderLeft: '2.5px solid var(--color-warning)',
                            color: 'var(--color-text-body)',
                            fontSize: '12px',
                            lineHeight: 1.55,
                          }}
                        >
                          <FileCheck
                            size={14}
                            color="var(--color-warning)"
                            style={{ flexShrink: 0, marginTop: '2px' }}
                          />
                          <span>{item.evidence_required}</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>-</span>
                      )}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <span
                        style={{
                          fontSize: '12.5px',
                          lineHeight: 1.55,
                          fontWeight: item.is_disqualification ? 600 : 400,
                          color: item.is_disqualification ? 'var(--color-danger)' : 'var(--color-text-secondary)',
                        }}
                      >
                        {item.consequence || (item.is_disqualification ? '资格审查不通过 / 废标' : '影响评审')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )}

        {/* 3. 评分细则得分点拆解 */}
        {renderSectionCard(
          'scoring_points',
          '三、评分细则得分点拆解',
          '逐项明确拿满分档位、得分抓手与建议应答章节',
          filteredKeyPoints.scoring_points.length,
          'var(--color-success)',
          'bm-badge bm-badge-success',
          <Award size={15} color="var(--color-success)" />,
          <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '130px' }}>类别 / 条款</th>
                  <th style={{ width: '170px' }}>评分项名称</th>
                  <th style={{ width: '86px', textAlign: 'center' }}>分值</th>
                  <th>拿满分具体评判标准</th>
                  <th style={{ width: '250px' }}>得分抓手 / 佐证与建议章节</th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.scoring_points.map((item, idx) => {
                  const catColor = getScoreCategoryColor(item.category, idx);
                  return (
                    <tr key={item.id || idx}>
                      <td style={{ verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', alignItems: 'flex-start' }}>
                          <span className="bm-badge bm-badge-neutral" style={{ color: 'var(--color-text-body)' }}>
                            <span
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '50%',
                                background: catColor,
                                flexShrink: 0,
                              }}
                            />
                            <span>{item.category || '评分项'}</span>
                          </span>
                          {item.clause_no && (
                            <span
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                fontFamily: 'var(--font-mono)',
                              }}
                            >
                              {item.clause_no}
                            </span>
                          )}
                        </div>
                      </td>
                      <td
                        style={{
                          verticalAlign: 'top',
                          fontWeight: 600,
                          color: 'var(--color-text)',
                          fontSize: '13px',
                          lineHeight: 1.55,
                        }}
                      >
                        {item.item}
                      </td>
                      <td style={{ verticalAlign: 'top', textAlign: 'center' }}>
                        <span
                          className="bm-badge bm-badge-success"
                          style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
                        >
                          {formatScore(Number(item.score) || 0)} 分
                        </span>
                      </td>
                      <td
                        style={{
                          verticalAlign: 'top',
                          color: 'var(--color-text-body)',
                          fontSize: '13px',
                          lineHeight: 1.6,
                        }}
                      >
                        {item.full_score_criteria || '-'}
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {item.evidence_or_focus && item.evidence_or_focus.trim() && (
                            <div
                              style={{
                                padding: '6px 9px',
                                borderRadius: 'var(--radius-sm)',
                                background: 'var(--color-surface-subtle)',
                                border: '1px solid var(--color-border)',
                                borderLeft: '2.5px solid var(--color-success)',
                                color: 'var(--color-text-body)',
                                fontSize: '12px',
                                lineHeight: 1.55,
                              }}
                            >
                              {item.evidence_or_focus}
                            </div>
                          )}
                          {item.suggested_section && item.suggested_section.trim() && (
                            <span
                              className="bm-badge bm-badge-primary"
                              style={{
                                alignSelf: 'flex-start',
                                height: 'auto',
                                padding: '3px 8px',
                                borderRadius: 'var(--radius-sm)',
                                whiteSpace: 'normal',
                                lineHeight: 1.4,
                              }}
                            >
                              <BookOpen size={12} style={{ flexShrink: 0 }} />
                              <span>建议章节：{item.suggested_section}</span>
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>,
          scoringCategoryTotals.length > 0 ? (
            <>
              {scoringCategoryTotals.map(([cat, total], idx) => (
                <span
                  key={cat}
                  className="bm-badge bm-badge-neutral"
                  style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-body)' }}
                >
                  <span
                    style={{
                      width: '6px',
                      height: '6px',
                      borderRadius: '50%',
                      background: getScoreCategoryColor(cat, idx),
                      flexShrink: 0,
                    }}
                  />
                  <span>
                    {cat} {formatScore(total)}分
                  </span>
                </span>
              ))}
              <span
                className="bm-badge bm-badge-success"
                style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
              >
                合计 {formatScore(keyPoints.summary.total_score)} 分
              </span>
            </>
          ) : undefined,
        )}

        {/* 4. 商务报价与合同硬指标 */}
        {renderSectionCard(
          'commercial_contract',
          '四、商务报价与合同硬指标',
          '最高限价、保证金、有效期、工期、质保期、付款与违约等商务底线',
          filteredKeyPoints.commercial_contract.length,
          'var(--color-warning)',
          'bm-badge bm-badge-warning',
          <Briefcase size={15} color="var(--color-warning)" />,
          <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '116px' }}>条款号</th>
                  <th style={{ width: '195px' }}>商务 / 合同指标</th>
                  <th style={{ width: '220px' }}>核心数值 / 结论</th>
                  <th>具体规则说明</th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.commercial_contract.map((item, idx) => (
                  <tr key={item.id || idx}>
                    <td
                      style={{
                        verticalAlign: 'top',
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        fontFamily: 'var(--font-mono)',
                        borderLeft: `3px solid ${item.is_redline ? 'var(--color-danger)' : 'transparent'}`,
                      }}
                    >
                      {item.clause_no || '-'}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, color: 'var(--color-text)', fontSize: '13px' }}>
                          {item.topic}
                        </span>
                        {item.is_redline && <span className="bm-badge bm-badge-danger">红线硬指标</span>}
                      </div>
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <span
                        className={`bm-badge ${item.is_redline ? 'bm-badge-danger' : 'bm-badge-primary'}`}
                        style={{
                          height: 'auto',
                          padding: '3px 9px',
                          borderRadius: 'var(--radius-sm)',
                          whiteSpace: 'normal',
                          lineHeight: 1.45,
                          fontWeight: 600,
                        }}
                      >
                        {item.value || '-'}
                      </span>
                    </td>
                    <td
                      style={{
                        verticalAlign: 'top',
                        color: 'var(--color-text-body)',
                        fontSize: '13px',
                        lineHeight: 1.6,
                      }}
                    >
                      {item.detail || '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )}

        {/* 5. 签署封装与递交硬性点 */}
        {renderSectionCard(
          'submission_format',
          '五、签署封装与递交硬性点',
          '正副本、签章骑缝章、密封包装、CA电子标格式、答疑与开标截止',
          filteredKeyPoints.submission_format.length,
          'var(--color-primary)',
          'bm-badge bm-badge-primary',
          <Send size={15} color="var(--color-primary)" />,
          <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="bm-table">
              <thead>
                <tr>
                  <th style={{ width: '116px' }}>条款号</th>
                  <th style={{ width: '180px' }}>硬性事项</th>
                  <th>具体操作要求</th>
                  <th style={{ width: '230px' }}>时间节点 / 地点</th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.submission_format.map((item, idx) => (
                  <tr key={item.id || idx}>
                    <td
                      style={{
                        verticalAlign: 'top',
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        fontFamily: 'var(--font-mono)',
                      }}
                    >
                      {item.clause_no || '-'}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      <span
                        className="bm-badge bm-badge-primary"
                        style={{
                          height: 'auto',
                          padding: '3px 9px',
                          borderRadius: 'var(--radius-sm)',
                          whiteSpace: 'normal',
                          lineHeight: 1.4,
                        }}
                      >
                        {item.topic}
                      </span>
                    </td>
                    <td
                      style={{
                        verticalAlign: 'top',
                        color: 'var(--color-text)',
                        fontSize: '13px',
                        lineHeight: 1.6,
                      }}
                    >
                      {item.requirement}
                    </td>
                    <td style={{ verticalAlign: 'top' }}>
                      {item.deadline_or_location && item.deadline_or_location.trim() ? (
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'flex-start',
                            gap: '6px',
                            padding: '6px 9px',
                            borderRadius: 'var(--radius-sm)',
                            background: 'var(--color-surface-subtle)',
                            border: '1px solid var(--color-border)',
                            borderLeft: '2.5px solid var(--color-primary)',
                            color: 'var(--color-text-body)',
                            fontSize: '12px',
                            lineHeight: 1.55,
                          }}
                        >
                          <Clock size={13} color="var(--color-primary)" style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>{item.deadline_or_location}</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>-</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )}

        {/* 6. 排他倾向风险与质疑澄清点 */}
        {renderSectionCard(
          'risk_clarification',
          '六、排他倾向风险与质疑澄清点',
          '控标参数、倾向性评分、苛刻商务条款与前后矛盾的应对建议',
          filteredKeyPoints.risk_clarification.length,
          'var(--color-warning)',
          'bm-badge bm-badge-warning',
          <Flag size={15} color="var(--color-warning)" />,
          <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {filteredKeyPoints.risk_clarification.map((item, idx) => {
              const sev = SEVERITY_META[item.severity] || SEVERITY_META.medium;
              return (
                <div
                  key={item.id || idx}
                  style={{
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                    borderLeft: `3px solid ${sev.color}`,
                    background: 'var(--color-surface)',
                    padding: '13px 16px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      flexWrap: 'wrap',
                      marginBottom: '8px',
                    }}
                  >
                    <span className={sev.badgeClass}>{sev.label}</span>
                    <span className="bm-badge bm-badge-neutral" style={{ color: 'var(--color-text-body)' }}>
                      {item.category || '风险条款'}
                    </span>
                    {item.clause_no && (
                      <span
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-secondary)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        条款：{item.clause_no}
                      </span>
                    )}
                    {item.id && (
                      <span
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-muted)',
                          marginLeft: 'auto',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        {item.id}
                      </span>
                    )}
                  </div>

                  {item.clause_content && (
                    <div
                      style={{
                        padding: '8px 11px',
                        background: 'var(--color-surface-subtle)',
                        borderLeft: '3px solid var(--color-border-strong)',
                        borderRadius: '0 var(--radius-sm) var(--radius-sm) 0',
                        fontSize: '12.5px',
                        color: 'var(--color-text-body)',
                        marginBottom: '8px',
                        lineHeight: 1.6,
                      }}
                    >
                      <strong style={{ color: 'var(--color-text-secondary)' }}>问题条款原文：</strong>
                      {item.clause_content}
                    </div>
                  )}

                  {item.analysis && (
                    <div
                      style={{
                        fontSize: '13px',
                        color: 'var(--color-text)',
                        lineHeight: 1.6,
                        marginBottom: item.action_suggestion ? '8px' : 0,
                      }}
                    >
                      <strong style={{ color: 'var(--color-text-secondary)' }}>倾向性与风险分析：</strong>
                      {item.analysis}
                    </div>
                  )}

                  {item.action_suggestion && (
                    <div
                      className="bm-callout bm-callout-success"
                      style={{ padding: '8px 12px', fontSize: '12.5px', lineHeight: 1.6 }}
                    >
                      <div>
                        <strong>建议澄清 / 应对动作：</strong>
                        {item.action_suggestion}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>,
        )}
      </div>
    );
  };

  const renderMandatoryTab = () => {
    const view = effectiveMandatory;
    const isDeepScanned = Boolean(mandatoryData && view?.source === 'deep_scan');
    const isFiltered =
      mandatorySearch.trim() !== '' ||
      mandatoryMarkerFilter !== 'all' ||
      mandatorySectionFilter !== 'all';

    const showParamsSection =
      (mandatorySectionFilter === 'all' || mandatorySectionFilter === 'params') &&
      (filteredMandatory.mandatory_params.length > 0 || (!isFiltered && (view?.mandatory_params.length ?? 0) > 0));
    const showDisqSection =
      (mandatorySectionFilter === 'all' || mandatorySectionFilter === 'disqualification') &&
      (filteredMandatory.disqualification_clauses.length > 0 ||
        (!isFiltered && (view?.disqualification_clauses.length ?? 0) > 0));
    const showQualsSection =
      (mandatorySectionFilter === 'all' || mandatorySectionFilter === 'qualifications') &&
      (filteredMandatory.hard_qualifications.length > 0 ||
        (!isFiltered && (view?.hard_qualifications.length ?? 0) > 0));
    const showCommSection =
      (mandatorySectionFilter === 'all' || mandatorySectionFilter === 'commercial') &&
      (filteredMandatory.commercial_redlines.length > 0 ||
        (!isFiltered && (view?.commercial_redlines.length ?? 0) > 0));

    return (
      <div>
        {/* 下游衔接说明（渐进式披露） */}
        <details
          className="bm-callout bm-callout-info"
          style={{ display: 'block', marginBottom: '14px', padding: '9px 14px' }}
        >
          <summary
            style={{
              cursor: 'pointer',
              fontWeight: 600,
              fontSize: '13px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              userSelect: 'none',
            }}
          >
            <ShieldAlert size={15} style={{ flexShrink: 0 }} />
            <span>与下游联动：本页汇总的 ★/▲ 参数与废标红线将自动推送至「Step 2 投标生成」</span>
            <span style={{ marginLeft: 'auto', fontSize: '12px', fontWeight: 500, opacity: 0.85 }}>展开说明</span>
          </summary>
          <p
            style={{
              marginTop: '6px',
              paddingLeft: '23px',
              fontSize: '12.5px',
              lineHeight: 1.6,
              color: 'var(--color-text-body)',
            }}
          >
            集中汇总本招标文件中所有不可偏离的 ★/▲ 技术参数、废标红线条款、硬性资格门槛与商务合同限额。进入下一步『投标生成』撰写各章正文时，系统会自动匹配并推送本章关联的实质性要求，辅助逐条正面响应。
          </p>
        </details>

        {/* 顶部操作栏 */}
        <div
          className="bm-toolbar"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="bm-section-title" style={{ fontSize: '14px' }}>
              <Shield size={16} color="var(--color-warning)" />
              <span>实质性要求与红线总览</span>
            </span>
            {view && (
              <>
                <span className={`bm-badge ${isDeepScanned ? 'bm-badge-success' : 'bm-badge-primary'}`}>
                  {isDeepScanned ? '已完成全书 ★/▲ 深度扫描核验（已持久化）' : '已从重点提炼自动汇总'}
                </span>
                <span className="bm-section-meta">
                  共 {view.totalCount} 项实质性条目
                  {!isDeepScanned ? '（建议运行全书深度扫描核验，防遗漏行级 ★/▲ 参数）' : ''}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={handleExtractMandatory}
            disabled={mandatoryLoading || loading}
            className={`bm-btn bm-btn-sm ${
              !view ? 'bm-btn-secondary' : isDeepScanned ? 'bm-btn-soft' : 'bm-btn-primary'
            }`}
          >
            {mandatoryLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Shield size={14} />
            )}
            <span>{mandatoryLoading ? '正在全书扫描核验...' : '全书 ★/▲ 深度扫描核验'}</span>
          </button>
        </div>

        {!view ? (
          <div
            className="bm-empty"
            style={{
              padding: '44px 24px',
              background: 'var(--color-surface-subtle)',
              borderRadius: 'var(--radius-lg)',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <Shield size={32} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              暂未提取到实质性要求与红线数据
            </div>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-text-secondary)',
                maxWidth: '520px',
                margin: '0 auto 18px',
                lineHeight: 1.65,
              }}
            >
              点击下方按钮即可执行全书确定性 ★/▲ 行级扫描 + AI 深度提取，完整识别强制技术参数、废标红线、硬性资格门槛与商务合同限额。
            </p>
            <button
              type="button"
              onClick={handleExtractMandatory}
              disabled={mandatoryLoading || loading}
              className="bm-btn bm-btn-primary"
            >
              {mandatoryLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={14} />
              )}
              <span>{mandatoryLoading ? '正在全书扫描核验...' : '全书 ★/▲ 深度扫描核验'}</span>
            </button>
          </div>
        ) : (
          <>
            {/* 4 张核心汇总纯白指标卡 */}
            <div
              className="bm-kpi-grid"
              style={{
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                marginBottom: '16px',
              }}
            >
              {/* 1. ★/▲ 强制与重要参数 */}
              <button
                type="button"
                onClick={() =>
                  setMandatorySectionFilter((prev) => (prev === 'params' ? 'all' : 'params'))
                }
                className={`bm-kpi-card is-interactive bm-kpi-accent-warning${
                  mandatorySectionFilter === 'params' ? ' is-active' : ''
                }`}
              >
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">★/▲ 强制与重要参数</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: 'var(--color-warning-light)', color: 'var(--color-warning)' }}
                  >
                    <Star size={14} />
                  </span>
                </div>
                <div
                  className="bm-kpi-value"
                  style={{
                    color:
                      view.mandatory_params.length > 0
                        ? 'var(--color-warning-hover)'
                        : 'var(--color-text-muted)',
                  }}
                >
                  {view.mandatory_params.length}
                </div>
                <div className="bm-kpi-meta" style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <span
                    style={{
                      color: view.starCount > 0 ? 'var(--color-danger)' : 'var(--color-text-secondary)',
                      fontWeight: 600,
                    }}
                  >
                    ★ 强制 {view.starCount}
                  </span>
                  <span
                    style={{
                      color: view.triangleCount > 0 ? 'var(--color-warning-hover)' : 'var(--color-text-secondary)',
                      fontWeight: 600,
                    }}
                  >
                    ▲ 重要 {view.triangleCount}
                  </span>
                  {view.otherParamCount > 0 && <span>其他 {view.otherParamCount}</span>}
                </div>
              </button>

              {/* 2. 废标红线条款 */}
              <button
                type="button"
                onClick={() =>
                  setMandatorySectionFilter((prev) =>
                    prev === 'disqualification' ? 'all' : 'disqualification',
                  )
                }
                className={`bm-kpi-card is-interactive bm-kpi-accent-danger${
                  mandatorySectionFilter === 'disqualification' ? ' is-active' : ''
                }`}
              >
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">废标红线条款</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: 'var(--color-danger-light)', color: 'var(--color-danger)' }}
                  >
                    <ShieldAlert size={14} />
                  </span>
                </div>
                <div
                  className="bm-kpi-value"
                  style={{
                    color:
                      view.disqualification_clauses.length > 0
                        ? 'var(--color-danger)'
                        : 'var(--color-text-muted)',
                  }}
                >
                  {view.disqualification_clauses.length}
                </div>
                <div className="bm-kpi-meta">
                  {view.disqualification_clauses.length > 0
                    ? '不满足将直接废标，须逐条回应'
                    : '未识别到显式废标条款'}
                </div>
              </button>

              {/* 3. 硬性资格门槛 */}
              <button
                type="button"
                onClick={() =>
                  setMandatorySectionFilter((prev) =>
                    prev === 'qualifications' ? 'all' : 'qualifications',
                  )
                }
                className={`bm-kpi-card is-interactive bm-kpi-accent-primary${
                  mandatorySectionFilter === 'qualifications' ? ' is-active' : ''
                }`}
              >
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">硬性资格门槛</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
                  >
                    <FileCheck size={14} />
                  </span>
                </div>
                <div
                  className="bm-kpi-value"
                  style={{
                    color:
                      view.hard_qualifications.length > 0
                        ? 'var(--color-text)'
                        : 'var(--color-text-muted)',
                  }}
                >
                  {view.hard_qualifications.length}
                </div>
                <div className="bm-kpi-meta">资质 / 业绩 / 人员 / 财务门槛</div>
              </button>

              {/* 4. 评分权重分布 */}
              <div className="bm-kpi-card bm-kpi-accent-success">
                <div className="bm-kpi-head">
                  <span className="bm-kpi-label">评分权重分布</span>
                  <span
                    className="bm-kpi-icon"
                    style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}
                  >
                    <BarChart3 size={14} />
                  </span>
                </div>
                {view.scoring_weights.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '2px' }}>
                    <div
                      style={{
                        display: 'flex',
                        height: '7px',
                        borderRadius: '999px',
                        overflow: 'hidden',
                        background: 'var(--color-surface-muted)',
                      }}
                    >
                      {view.scoring_weights.map((w) => (
                        <div
                          key={w.key}
                          title={`${w.label}: ${w.value}${w.scoreDetail ? ` (${w.scoreDetail})` : ''}`}
                          style={{
                            width: `${Math.max(6, w.pct || 100 / view.scoring_weights.length)}%`,
                            background: w.color,
                          }}
                        />
                      ))}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                      {view.scoring_weights.map((w) => (
                        <span
                          key={w.key}
                          title={w.scoreDetail ? `${w.label} ${w.scoreDetail}` : undefined}
                          className="bm-badge bm-badge-neutral"
                          style={{
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--color-text-body)',
                          }}
                        >
                          <span
                            style={{
                              width: '6px',
                              height: '6px',
                              borderRadius: '50%',
                              background: w.color,
                              flexShrink: 0,
                            }}
                          />
                          <span>
                            {w.label} {w.value}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="bm-kpi-meta" style={{ marginTop: '4px' }}>
                    暂未提取到商务/技术/价格权重占比
                  </div>
                )}
              </div>
            </div>

            {/* 搜索与快捷筛选工具条 */}
            <div
              style={{
                background: 'var(--color-surface-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: '10px',
                padding: '12px 14px',
                marginBottom: '16px',
              }}
            >
              <div className="bm-filter-bar" style={{ justifyContent: 'space-between' }}>
                <div className="bm-search-box" style={{ flex: '1 1 280px', minWidth: '220px' }}>
                  <span className="bm-search-icon">
                    <Search size={14} />
                  </span>
                  <input
                    type="text"
                    value={mandatorySearch}
                    onChange={(e) => setMandatorySearch(e.target.value)}
                    placeholder="按编号、条款号、模块分类、★/▲ 参数要求、废标条款、资格门槛或商务限额实时搜索..."
                    className="bm-input bm-input-sm"
                    style={{
                      background: 'var(--color-surface)',
                      paddingRight: mandatorySearch ? '30px' : '12px',
                    }}
                  />
                  {mandatorySearch && (
                    <button
                      type="button"
                      onClick={() => setMandatorySearch('')}
                      title="清空搜索"
                      aria-label="清空搜索"
                      style={{
                        position: 'absolute',
                        right: '7px',
                        background: 'transparent',
                        border: 'none',
                        cursor: 'pointer',
                        color: 'var(--color-text-muted)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        padding: '2px',
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                {/* 板块筛选 */}
                <div className="bm-segmented" role="tablist" aria-label="按板块筛选">
                  {(
                    [
                      { key: 'all', label: '全部模块', count: view.totalCount },
                      { key: 'params', label: '★/▲ 参数', count: view.mandatory_params.length },
                      { key: 'disqualification', label: '废标红线', count: view.disqualification_clauses.length },
                      { key: 'qualifications', label: '硬性资格', count: view.hard_qualifications.length },
                      { key: 'commercial', label: '商务红线', count: view.commercial_redlines.length },
                    ] as Array<{ key: MandatorySectionFilter; label: string; count: number }>
                  ).map((opt) => {
                    const active = mandatorySectionFilter === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setMandatorySectionFilter(opt.key)}
                        className={`bm-segmented-item${active ? ' is-active' : ''}`}
                        style={{ height: '26px', padding: '0 10px', fontSize: '12px' }}
                      >
                        <span>{opt.label}</span>
                        <span className="bm-tab-count">{opt.count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* ★/▲ 级别细分筛选与当前命中数 */}
              {(((mandatorySectionFilter === 'all' || mandatorySectionFilter === 'params') &&
                view.mandatory_params.length > 0) ||
                isFiltered) && (
                <div
                  className="bm-toolbar"
                  style={{
                    marginTop: '10px',
                    paddingTop: '10px',
                    borderTop: '1px solid var(--color-border)',
                  }}
                >
                  {(mandatorySectionFilter === 'all' || mandatorySectionFilter === 'params') &&
                  view.mandatory_params.length > 0 ? (
                    <div className="bm-filter-bar" style={{ gap: '8px' }}>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
                        参数级别：
                      </span>
                      <div className="bm-segmented" role="tablist" aria-label="按参数级别筛选">
                        {(
                          [
                            { key: 'all', label: '全部参数', count: view.mandatory_params.length },
                            { key: 'star', label: '★ 强制参数', count: view.starCount },
                            { key: 'triangle', label: '▲ 重要参数', count: view.triangleCount },
                            ...(view.otherParamCount > 0
                              ? [
                                  {
                                    key: 'other' as MandatoryMarkerFilter,
                                    label: '其他实质性',
                                    count: view.otherParamCount,
                                  },
                                ]
                              : []),
                          ] as Array<{ key: MandatoryMarkerFilter; label: string; count: number }>
                        ).map((opt) => {
                          const active = mandatoryMarkerFilter === opt.key;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              onClick={() => setMandatoryMarkerFilter(opt.key)}
                              className={`bm-segmented-item${active ? ' is-active' : ''}`}
                              style={{ height: '24px', padding: '0 9px', fontSize: '12px' }}
                            >
                              <span>{opt.label}</span>
                              <span className="bm-tab-count">{opt.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                      已启用板块 / 关键词过滤
                    </span>
                  )}

                  {isFiltered && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }}>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                        当前命中 <strong style={{ color: 'var(--color-text)' }}>{filteredMandatory.totalMatches}</strong> 项
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setMandatorySearch('');
                          setMandatoryMarkerFilter('all');
                          setMandatorySectionFilter('all');
                        }}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                      >
                        重置筛选
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 筛选零命中提示 */}
            {isFiltered && filteredMandatory.totalMatches === 0 && (
              <div
                className="bm-empty"
                style={{
                  background: 'var(--color-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px dashed var(--color-border-strong)',
                  marginBottom: '16px',
                }}
              >
                <Search size={26} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
                <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
                  未匹配到符合条件的实质性要求条目
                </div>
                <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
                  当前搜索关键词或筛选条件下无结果，可重置筛选查看全部 {view.totalCount} 项实质性要求。
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setMandatorySearch('');
                    setMandatoryMarkerFilter('all');
                    setMandatorySectionFilter('all');
                  }}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  重置筛选条件
                </button>
              </div>
            )}

            {/* 板块 1: ★/▲ 强制与重要参数表 */}
            {showParamsSection && (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '16px' }}>
                <div
                  style={{
                    padding: '12px 16px',
                    background: 'var(--color-surface)',
                    borderBottom: '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-danger)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Star size={15} color="var(--color-danger)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      1. ★/▲ 强制与重要参数表
                    </span>
                    <span className="bm-badge bm-badge-danger" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.mandatory_params.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    ★ 不可偏离（负偏离即废标） · ▲ 重要指标（偏离将重点扣分）
                  </span>
                </div>

                <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '96px' }}>编号</th>
                        <th style={{ width: '108px' }}>级别标记</th>
                        <th style={{ width: '136px' }}>模块分类</th>
                        <th>具体参数要求</th>
                        <th style={{ width: '225px' }}>条款来源与所需佐证</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMandatory.mandatory_params.map((item, idx) => {
                        const leftAccent =
                          item.kind === 'star'
                            ? 'var(--color-danger)'
                            : item.kind === 'triangle'
                              ? 'var(--color-warning)'
                              : 'transparent';
                        return (
                          <tr key={`${item.id}-${idx}`}>
                            <td
                              style={{
                                verticalAlign: 'top',
                                fontFamily: 'var(--font-mono)',
                                fontSize: '12px',
                                color: 'var(--color-text-secondary)',
                                borderLeft: `3px solid ${leftAccent}`,
                              }}
                            >
                              {item.id}
                            </td>
                            <td style={{ verticalAlign: 'top' }}>
                              {item.kind === 'star' ? (
                                <span className="bm-badge bm-badge-danger">★ 强制</span>
                              ) : item.kind === 'triangle' ? (
                                <span className="bm-badge bm-badge-warning">▲ 重要</span>
                              ) : (
                                <span className="bm-badge bm-badge-neutral">{item.marker || '实质性'}</span>
                              )}
                            </td>
                            <td style={{ verticalAlign: 'top' }}>
                              <span
                                className="bm-badge bm-badge-neutral"
                                style={{
                                  height: 'auto',
                                  padding: '3px 8px',
                                  borderRadius: 'var(--radius-sm)',
                                  whiteSpace: 'normal',
                                  lineHeight: 1.4,
                                  color: 'var(--color-text-body)',
                                }}
                              >
                                {item.module}
                              </span>
                            </td>
                            <td
                              style={{
                                verticalAlign: 'top',
                                color: 'var(--color-text)',
                                fontSize: '13px',
                                lineHeight: 1.6,
                              }}
                            >
                              <div>{item.content}</div>
                              {item.source_quote && item.source_quote.trim() !== item.content.trim() && (
                                <div
                                  style={{
                                    marginTop: '8px',
                                    padding: '6px 10px',
                                    borderLeft: '3px solid var(--color-border-strong)',
                                    background: 'var(--color-surface-subtle)',
                                    fontSize: '12px',
                                    lineHeight: 1.55,
                                    color: 'var(--color-text-secondary)',
                                    borderRadius: '0 var(--radius-sm) var(--radius-sm) 0',
                                  }}
                                >
                                  原文摘录：{item.source_quote}
                                </div>
                              )}
                            </td>
                            <td style={{ verticalAlign: 'top' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                                {item.clause_no ? (
                                  <span
                                    style={{
                                      fontSize: '12px',
                                      fontFamily: 'var(--font-mono)',
                                      color: 'var(--color-text-secondary)',
                                    }}
                                  >
                                    条款：{item.clause_no}
                                  </span>
                                ) : null}
                                {item.evidence_required ? (
                                  <div
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'flex-start',
                                      gap: '6px',
                                      padding: '6px 9px',
                                      borderRadius: 'var(--radius-sm)',
                                      background: 'var(--color-surface-subtle)',
                                      border: '1px solid var(--color-border)',
                                      borderLeft: '2.5px solid var(--color-warning)',
                                      color: 'var(--color-text-body)',
                                      fontSize: '12px',
                                      lineHeight: 1.55,
                                    }}
                                  >
                                    <FileCheck
                                      size={13}
                                      color="var(--color-warning)"
                                      style={{ flexShrink: 0, marginTop: '2px' }}
                                    />
                                    <span>{item.evidence_required}</span>
                                  </div>
                                ) : !item.clause_no ? (
                                  <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>-</span>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* 板块 2: 废标红线条款清单 */}
            {showDisqSection && (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '16px' }}>
                <div
                  style={{
                    padding: '12px 16px',
                    background: 'var(--color-surface)',
                    borderBottom: '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-danger)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <ShieldAlert size={15} color="var(--color-danger)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      2. 废标红线条款清单
                    </span>
                    <span className="bm-badge bm-badge-danger" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.disqualification_clauses.length} 条
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    任何一条未满足或未按要求提供佐证，均可能触发否决投标
                  </span>
                </div>

                <div style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {filteredMandatory.disqualification_clauses.map((item, idx) => (
                    <div
                      key={`${item.id}-${idx}`}
                      style={{
                        padding: '12px 14px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        borderLeft: `3px solid ${item.isCritical ? 'var(--color-danger)' : 'var(--color-warning)'}`,
                        background: 'var(--color-surface)',
                        fontSize: '13px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          marginBottom: '6px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                            fontWeight: 600,
                          }}
                        >
                          {item.id}
                        </span>
                        <span className={`bm-badge ${item.isCritical ? 'bm-badge-danger' : 'bm-badge-warning'}`}>
                          {item.isCritical ? '致命废标' : '警告风险'}
                        </span>
                        {item.clause_no && (
                          <span className="bm-badge bm-badge-neutral" style={{ fontFamily: 'var(--font-mono)' }}>
                            条款：{item.clause_no}
                          </span>
                        )}
                      </div>
                      <div style={{ color: 'var(--color-text)', lineHeight: 1.6 }}>{item.content}</div>
                      {item.consequence && (
                        <div
                          style={{
                            marginTop: '6px',
                            fontSize: '12.5px',
                            color: 'var(--color-danger)',
                            fontWeight: 500,
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                          }}
                        >
                          <AlertCircle size={13} style={{ flexShrink: 0 }} />
                          <span>不满足后果：{item.consequence}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 板块 3: 硬性资格要求卡片网格 */}
            {showQualsSection && (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '16px' }}>
                <div
                  style={{
                    padding: '12px 16px',
                    background: 'var(--color-surface)',
                    borderBottom: '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <FileCheck size={15} color="var(--color-primary)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      3. 硬性资格要求清单
                    </span>
                    <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.hard_qualifications.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    资格预审 / 符合性审查所需的资质、业绩、人员与财务证明材料
                  </span>
                </div>

                <div
                  style={{
                    padding: '14px 16px',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
                    gap: '12px',
                  }}
                >
                  {filteredMandatory.hard_qualifications.map((item, idx) => (
                    <div
                      key={`${item.id}-${idx}`}
                      style={{
                        padding: '13px 14px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        borderLeft: `3px solid ${
                          item.is_disqualification ? 'var(--color-danger)' : 'var(--color-primary)'
                        }`,
                        background: 'var(--color-surface)',
                        fontSize: '13px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '6px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span className="bm-badge bm-badge-primary">{item.type}</span>
                          {item.is_disqualification && <span className="bm-badge bm-badge-danger">废标红线</span>}
                        </div>
                        <span
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                          }}
                        >
                          {item.clause_no ? `${item.id} · ${item.clause_no}` : item.id}
                        </span>
                      </div>
                      <div style={{ color: 'var(--color-text)', lineHeight: 1.6 }}>{item.content}</div>
                      {item.evidence_required && (
                        <div
                          style={{
                            marginTop: 'auto',
                            padding: '6px 10px',
                            borderRadius: 'var(--radius-sm)',
                            background: 'var(--color-surface-subtle)',
                            border: '1px solid var(--color-border)',
                            borderLeft: '2.5px solid var(--color-primary)',
                            fontSize: '12px',
                            color: 'var(--color-text-body)',
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '6px',
                            lineHeight: 1.55,
                          }}
                        >
                          <FileCheck
                            size={13}
                            color="var(--color-primary)"
                            style={{ flexShrink: 0, marginTop: '2px' }}
                          />
                          <span>佐证材料：{item.evidence_required}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 板块 4: 商务与合同硬红线表格 */}
            {showCommSection && (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '16px' }}>
                <div
                  style={{
                    padding: '12px 16px',
                    background: 'var(--color-surface)',
                    borderBottom: '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-warning)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Briefcase size={15} color="var(--color-warning)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      4. 商务与合同硬红线
                    </span>
                    <span className="bm-badge bm-badge-warning" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.commercial_redlines.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    最高限价、投标保证金、工期/交货期、质保期、付款方式等商务底线
                  </span>
                </div>

                <div className="bm-table-wrap" style={{ border: 'none', borderRadius: 0 }}>
                  <table className="bm-table">
                    <thead>
                      <tr>
                        <th style={{ width: '116px' }}>编号 / 条款</th>
                        <th style={{ width: '185px' }}>商务主题</th>
                        <th style={{ width: '220px' }}>核心指标 / 限额</th>
                        <th>具体规则说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMandatory.commercial_redlines.map((item, idx) => (
                        <tr key={`${item.id}-${idx}`}>
                          <td
                            style={{
                              verticalAlign: 'top',
                              fontFamily: 'var(--font-mono)',
                              fontSize: '12px',
                              color: 'var(--color-text-secondary)',
                              borderLeft: `3px solid ${item.is_redline ? 'var(--color-danger)' : 'transparent'}`,
                            }}
                          >
                            <div>{item.id}</div>
                            {item.clause_no && (
                              <div style={{ color: 'var(--color-text-muted)', marginTop: '2px' }}>
                                {item.clause_no}
                              </div>
                            )}
                          </td>
                          <td style={{ verticalAlign: 'top' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 600, color: 'var(--color-text)', fontSize: '13px' }}>
                                {item.topic}
                              </span>
                              {item.is_redline && <span className="bm-badge bm-badge-danger">红线</span>}
                            </div>
                          </td>
                          <td style={{ verticalAlign: 'top' }}>
                            <span
                              className={`bm-badge ${item.is_redline ? 'bm-badge-danger' : 'bm-badge-primary'}`}
                              style={{
                                height: 'auto',
                                padding: '3px 9px',
                                borderRadius: 'var(--radius-sm)',
                                whiteSpace: 'normal',
                                lineHeight: 1.45,
                                fontWeight: 600,
                              }}
                            >
                              {item.value}
                            </span>
                          </td>
                          <td
                            style={{
                              verticalAlign: 'top',
                              color: 'var(--color-text-body)',
                              fontSize: '13px',
                              lineHeight: 1.6,
                            }}
                          >
                            {item.detail || '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* 深度扫描原始 JSON 查看（仅已运行深度扫描时显示） */}
            {view.raw && (
              <details style={{ marginTop: '12px' }}>
                <summary
                  style={{
                    fontSize: '13px',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                    userSelect: 'none',
                    padding: '6px 0',
                    fontWeight: 500,
                  }}
                >
                  查看全书深度扫描原始 JSON 数据
                </summary>
                <CopyableJson data={view.raw} maxheight="280px" />
              </details>
            )}
          </>
        )}
      </div>
    );
  };

  const renderScoringMatrixTab = () => {
    const matrix = effectiveScoringMatrix;
    const isDerivedOnly = !scoringMatrix && Boolean(matrix);
    const hasEvidenceColumn = Boolean(matrix?.rows.some((r) => r.evidence_or_focus && r.evidence_or_focus.trim()));

    const categoryEntries = matrix
      ? Object.entries(matrix.category_scores || {}).filter(([, val]) => Number(val) > 0)
      : [];
    const totalForBar =
      categoryEntries.reduce((sum, [, val]) => sum + (Number(val) || 0), 0) ||
      matrix?.total_score ||
      1;

    return (
      <div>
        <div
          className="bm-toolbar"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="bm-section-title" style={{ fontSize: '14px' }}>
              <BarChart3 size={16} color="var(--color-success)" />
              <span>结构化评分矩阵</span>
            </span>
            {matrix && (
              <>
                <span
                  className="bm-badge bm-badge-success"
                  style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
                >
                  总分 {formatScore(matrix.total_score)} 分 · 共 {matrix.rows.length} 项
                </span>
                <span className="bm-section-meta">
                  {isDerivedOnly
                    ? '当前展示重点提炼同步结果'
                    : matrix.source === 'key_points'
                      ? '来源：重点提炼精准构建'
                      : matrix.source === 'dimensions'
                        ? '来源：15维度基础推导'
                        : '来源：AI 深度重构'}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={handleBuildScoringMatrix}
            disabled={matrixLoading || loading}
            className={`bm-btn bm-btn-sm ${matrix ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
          >
            {matrixLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <RefreshCw size={14} />
            )}
            <span>{matrixLoading ? '正在重构评分矩阵...' : 'AI 深度重构评分矩阵'}</span>
          </button>
        </div>

        {!matrix ? (
          <div
            className="bm-empty"
            style={{
              padding: '44px 24px',
              background: 'var(--color-surface-subtle)',
              borderRadius: 'var(--radius-lg)',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <Award size={32} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              暂未生成评分矩阵
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
              点击「立即构建评分矩阵」即可从全书评标办法提取完整分值构成与逐项评分标准。
            </p>
            <button
              type="button"
              onClick={handleBuildScoringMatrix}
              disabled={matrixLoading || loading}
              className="bm-btn bm-btn-primary"
            >
              {matrixLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={14} />
              )}
              <span>立即构建评分矩阵</span>
            </button>
          </div>
        ) : (
          <>
            {/* 分值构成条 */}
            {categoryEntries.length > 0 && (
              <div className="bm-card bm-card-pad-sm" style={{ marginBottom: '16px' }}>
                <div
                  style={{
                    fontSize: '12px',
                    fontWeight: 600,
                    color: 'var(--color-text-secondary)',
                    marginBottom: '10px',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  分值构成分布（总计 {formatScore(matrix.total_score)} 分）
                </div>
                <div
                  style={{
                    display: 'flex',
                    height: '10px',
                    borderRadius: '999px',
                    overflow: 'hidden',
                    background: 'var(--color-surface-muted)',
                    marginBottom: '10px',
                  }}
                >
                  {categoryEntries.map(([cat, score], idx) => {
                    const pct = Math.max(2, (Number(score) / totalForBar) * 100);
                    return (
                      <div
                        key={cat}
                        title={`${cat}: ${formatScore(Number(score))}分 (${Math.round((Number(score) / totalForBar) * 100)}%)`}
                        style={{
                          width: `${pct}%`,
                          background: getScoreCategoryColor(cat, idx),
                          transition: 'width 0.3s ease',
                        }}
                      />
                    );
                  })}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 18px' }}>
                  {categoryEntries.map(([cat, score], idx) => {
                    const color = getScoreCategoryColor(cat, idx);
                    const pct = Math.round((Number(score) / totalForBar) * 100);
                    return (
                      <div
                        key={cat}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          fontSize: '12.5px',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        <span
                          style={{
                            width: '8px',
                            height: '8px',
                            borderRadius: '2px',
                            background: color,
                            display: 'inline-block',
                          }}
                        />
                        <span style={{ color: 'var(--color-text-body)', fontWeight: 500 }}>{cat}</span>
                        <span style={{ color: 'var(--color-text)', fontWeight: 700 }}>
                          {formatScore(Number(score))} 分
                        </span>
                        <span style={{ color: 'var(--color-text-muted)' }}>({pct}%)</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 评分矩阵完整表格 */}
            <div className="bm-table-wrap">
              <table className="bm-table">
                <thead>
                  <tr>
                    <th style={{ width: '60px', textAlign: 'center' }}>序号</th>
                    <th style={{ width: '110px' }}>类别</th>
                    <th style={{ width: '185px' }}>评分项</th>
                    <th style={{ width: '88px', textAlign: 'center' }}>分值</th>
                    <th>评分标准与拿满分要求</th>
                    {hasEvidenceColumn && <th style={{ width: '205px' }}>得分抓手 / 佐证</th>}
                    <th style={{ width: '170px' }}>建议应答章节</th>
                  </tr>
                </thead>
                <tbody>
                  {matrix.rows.map((row, idx) => {
                    const catColor = getScoreCategoryColor(row.category || '', idx);
                    return (
                      <tr key={idx}>
                        <td
                          style={{
                            verticalAlign: 'top',
                            textAlign: 'center',
                            color: 'var(--color-text-secondary)',
                            fontWeight: 600,
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {row.seq ?? idx + 1}
                        </td>
                        <td style={{ verticalAlign: 'top' }}>
                          <span className="bm-badge bm-badge-neutral" style={{ color: 'var(--color-text-body)' }}>
                            <span
                              style={{
                                width: '6px',
                                height: '6px',
                                borderRadius: '50%',
                                background: catColor,
                                flexShrink: 0,
                              }}
                            />
                            <span>{row.category || '未分类'}</span>
                          </span>
                        </td>
                        <td style={{ verticalAlign: 'top', fontWeight: 600, color: 'var(--color-text)' }}>
                          <div style={{ fontSize: '13px', lineHeight: 1.55 }}>{row.item}</div>
                          {row.clause_no && (
                            <div
                              style={{
                                fontSize: '12px',
                                color: 'var(--color-text-muted)',
                                fontWeight: 400,
                                marginTop: '3px',
                                fontFamily: 'var(--font-mono)',
                              }}
                            >
                              {row.clause_no}
                            </div>
                          )}
                        </td>
                        <td style={{ verticalAlign: 'top', textAlign: 'center' }}>
                          <span
                            className="bm-badge bm-badge-success"
                            style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}
                          >
                            {formatScore(Number(row.score) || 0)} 分
                          </span>
                        </td>
                        <td
                          style={{
                            verticalAlign: 'top',
                            color: 'var(--color-text-body)',
                            fontSize: '13px',
                            lineHeight: 1.6,
                          }}
                        >
                          {row.criteria || '-'}
                        </td>
                        {hasEvidenceColumn && (
                          <td
                            style={{
                              verticalAlign: 'top',
                              fontSize: '12.5px',
                              color: 'var(--color-text-body)',
                              lineHeight: 1.6,
                            }}
                          >
                            {row.evidence_or_focus || (
                              <span style={{ color: 'var(--color-text-muted)' }}>-</span>
                            )}
                          </td>
                        )}
                        <td style={{ verticalAlign: 'top' }}>
                          {row.response_section ? (
                            <span
                              className="bm-badge bm-badge-primary"
                              style={{
                                height: 'auto',
                                padding: '3px 8px',
                                borderRadius: 'var(--radius-sm)',
                                whiteSpace: 'normal',
                                lineHeight: 1.4,
                              }}
                            >
                              <BookOpen size={12} style={{ flexShrink: 0 }} />
                              <span>{row.response_section}</span>
                            </span>
                          ) : (
                            <span style={{ fontSize: '12px', color: 'var(--color-text-muted)' }}>-</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr style={{ background: 'var(--color-surface-subtle)', borderTop: '1px solid var(--color-border-strong)' }}>
                    <td
                      colSpan={3}
                      style={{ padding: '12px 14px', fontWeight: 600, color: 'var(--color-text)' }}
                    >
                      总计（{matrix.rows.length} 个评分项）
                    </td>
                    <td
                      style={{
                        padding: '12px 14px',
                        textAlign: 'center',
                        fontWeight: 700,
                        color: 'var(--color-success)',
                        fontSize: '14px',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {formatScore(matrix.total_score)} 分
                    </td>
                    <td colSpan={hasEvidenceColumn ? 3 : 2} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </>
        )}
      </div>
    );
  };

  const renderRiskAlertTab = () => {
    const riskData = effectiveRiskData;
    const isDerivedOnly = !riskFlags && Boolean(riskData);
    const allRisks = riskData?.risks || [];
    const filteredRisks =
      severityFilter === 'all'
        ? allRisks
        : allRisks.filter((r) => (r.severity || 'medium').toLowerCase() === severityFilter);

    const overallMeta =
      SEVERITY_META[(riskData?.overall_risk_level || 'medium').toLowerCase()] || SEVERITY_META.medium;

    const sevCards: Array<{ key: Exclude<SeverityFilter, 'all'>; label: string; count: number }> = [
      { key: 'critical', label: '致命风险', count: riskData?.by_severity?.critical || 0 },
      { key: 'high', label: '高风险', count: riskData?.by_severity?.high || 0 },
      { key: 'medium', label: '中风险', count: riskData?.by_severity?.medium || 0 },
      { key: 'low', label: '低风险', count: riskData?.by_severity?.low || 0 },
    ];

    return (
      <div>
        <div
          className="bm-toolbar"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <span className="bm-section-title" style={{ fontSize: '14px' }}>
              <ShieldAlert size={16} color="var(--color-danger)" />
              <span>全书风险预警与控标扫描</span>
            </span>
            {riskData && (
              <>
                <span className={overallMeta.badgeClass}>综合等级：{overallMeta.label}</span>
                <span className="bm-section-meta">
                  共识别 {riskData.total_risks ?? allRisks.length} 条风险
                  {isDerivedOnly ? '（来自重点提炼初筛，可运行深度扫描获取法律依据与质疑要点）' : ''}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={handleRiskAlert}
            disabled={riskLoading || loading}
            className={`bm-btn bm-btn-sm ${
              !riskData ? 'bm-btn-secondary' : isDerivedOnly ? 'bm-btn-primary' : 'bm-btn-soft'
            }`}
          >
            {riskLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Shield size={14} />
            )}
            <span>{riskLoading ? '正在全书深度扫描...' : '全书深度风险扫描'}</span>
          </button>
        </div>

        {!riskData ? (
          <div
            className="bm-empty"
            style={{
              padding: '44px 24px',
              background: 'var(--color-surface-subtle)',
              borderRadius: 'var(--radius-lg)',
              border: '1px dashed var(--color-border-strong)',
            }}
          >
            <Shield size={32} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              暂未执行全书深度风险扫描
            </div>
            <p
              style={{
                fontSize: '13px',
                color: 'var(--color-text-secondary)',
                marginBottom: '18px',
                maxWidth: '520px',
                lineHeight: 1.65,
              }}
            >
              系统将扫描排他性品牌参数、倾向性主观评分、苛刻履约/付款条款与法规冲突，输出质疑与应对要点。
            </p>
            <button
              type="button"
              onClick={handleRiskAlert}
              disabled={riskLoading || loading}
              className="bm-btn bm-btn-primary"
            >
              {riskLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <ShieldAlert size={14} />
              )}
              <span>立即执行全书深度风险扫描</span>
            </button>
          </div>
        ) : (
          <>
            {/* 风险等级分布纯白指标卡（支持点击按等级筛选） */}
            <div className="bm-kpi-grid" style={{ marginBottom: '16px' }}>
              {sevCards.map((card) => {
                const meta = SEVERITY_META[card.key];
                const active = severityFilter === card.key;
                const valueColor =
                  card.count > 0
                    ? card.key === 'critical'
                      ? 'var(--color-danger)'
                      : card.key === 'high' || card.key === 'medium'
                        ? 'var(--color-warning-hover)'
                        : 'var(--color-text)'
                    : 'var(--color-text-muted)';
                return (
                  <button
                    key={card.key}
                    type="button"
                    onClick={() => setSeverityFilter((prev) => (prev === card.key ? 'all' : card.key))}
                    className={`bm-kpi-card is-interactive ${meta.accentClass}${active ? ' is-active' : ''}`}
                  >
                    <div className="bm-kpi-head">
                      <span className="bm-kpi-label">{card.label}</span>
                      {active && <span className="bm-badge bm-badge-primary">已筛选</span>}
                    </div>
                    <div className="bm-kpi-value" style={{ color: valueColor }}>
                      {card.count}
                      <span
                        style={{
                          fontSize: '12px',
                          fontWeight: 500,
                          marginLeft: '4px',
                          color: 'var(--color-text-secondary)',
                        }}
                      >
                        条
                      </span>
                    </div>
                    <div className="bm-kpi-meta">
                      {active ? '再次点击取消筛选' : '点击筛选此级别风险'}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 总体应对建议 */}
            {riskData.actionable_recommendations && riskData.actionable_recommendations.length > 0 && (
              <div
                className="bm-callout bm-callout-info"
                style={{
                  marginBottom: '16px',
                  flexDirection: 'column',
                  gap: '6px',
                  padding: '12px 16px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: 600 }}>
                  <Scale size={15} />
                  <span>总体应对与质疑建议</span>
                </div>
                <ul
                  style={{
                    margin: 0,
                    paddingLeft: '18px',
                    fontSize: '13px',
                    color: 'var(--color-text-body)',
                    lineHeight: 1.65,
                  }}
                >
                  {riskData.actionable_recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* 风险条款详情卡片列表 */}
            {filteredRisks.length === 0 ? (
              <div
                className="bm-empty"
                style={{
                  padding: '28px 20px',
                  background: 'var(--color-surface-subtle)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--color-border)',
                  gap: '10px',
                }}
              >
                <span style={{ fontSize: '13px' }}>当前筛选等级下暂无风险条款</span>
                {severityFilter !== 'all' && (
                  <button
                    type="button"
                    onClick={() => setSeverityFilter('all')}
                    className="bm-btn bm-btn-secondary bm-btn-sm"
                  >
                    显示全部
                  </button>
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {filteredRisks.map((risk, idx) => {
                  const sevKey = (risk.severity || 'medium').toLowerCase();
                  const meta = SEVERITY_META[sevKey] || SEVERITY_META.medium;
                  const catLabel =
                    (risk.category && RISK_CATEGORY_LABELS[risk.category]) || risk.category || '风险提示';
                  const clauseText = risk.content || risk.clause_content || '';
                  const locationText = risk.location || risk.clause_no || '';
                  const suggestionText = risk.suggestion || risk.action_suggestion || '';

                  return (
                    <div
                      key={risk.id || idx}
                      className="bm-card"
                      style={{
                        borderLeft: `3px solid ${meta.color}`,
                        padding: '14px 16px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                          marginBottom: '10px',
                        }}
                      >
                        <span className={meta.badgeClass}>{meta.label}</span>
                        <span className="bm-badge bm-badge-neutral" style={{ color: 'var(--color-text-body)' }}>
                          {catLabel}
                        </span>
                        <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                          {risk.title || catLabel}
                        </span>
                        {locationText && (
                          <span
                            className="bm-badge bm-badge-neutral"
                            style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono)' }}
                          >
                            位置：{locationText}
                          </span>
                        )}
                      </div>

                      {clauseText && (
                        <div
                          style={{
                            padding: '8px 11px',
                            background: 'var(--color-surface-subtle)',
                            borderLeft: '3px solid var(--color-border-strong)',
                            borderRadius: '0 var(--radius-sm) var(--radius-sm) 0',
                            fontSize: '12.5px',
                            color: 'var(--color-text-body)',
                            marginBottom: '10px',
                            lineHeight: 1.6,
                          }}
                        >
                          <strong style={{ color: 'var(--color-text-secondary)' }}>原文条款：</strong>
                          {clauseText}
                        </div>
                      )}

                      {risk.analysis && (
                        <div
                          style={{
                            fontSize: '13px',
                            color: 'var(--color-text)',
                            lineHeight: 1.6,
                            marginBottom: '8px',
                          }}
                        >
                          <strong style={{ color: 'var(--color-text-secondary)' }}>风险分析：</strong>
                          {risk.analysis}
                        </div>
                      )}

                      {risk.legal_basis && (
                        <div
                          style={{
                            fontSize: '12.5px',
                            color: 'var(--color-text-secondary)',
                            lineHeight: 1.6,
                            marginBottom: '10px',
                          }}
                        >
                          <strong style={{ color: 'var(--color-text-body)' }}>法律依据：</strong>
                          {risk.legal_basis}
                        </div>
                      )}

                      {(suggestionText || risk.negotiation_points) && (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                            gap: '8px',
                          }}
                        >
                          {suggestionText && (
                            <div
                              className="bm-callout bm-callout-success"
                              style={{ padding: '8px 12px', fontSize: '12.5px', lineHeight: 1.6 }}
                            >
                              <div>
                                <strong>应对建议：</strong>
                                {suggestionText}
                              </div>
                            </div>
                          )}
                          {risk.negotiation_points && (
                            <div
                              className="bm-callout bm-callout-warning"
                              style={{ padding: '8px 12px', fontSize: '12.5px', lineHeight: 1.6 }}
                            >
                              <div>
                                <strong>质疑 / 投诉要点：</strong>
                                {risk.negotiation_points}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  const renderDoneWorkbench = () => {
    if (!interpretResult) return null;

    if (!interpretResult.success) {
      return (
        <>
          <div className="bm-callout bm-callout-danger">
            <AlertCircle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <div style={{ fontSize: '14px', fontWeight: 600, marginBottom: '4px' }}>解读失败</div>
              <p style={{ fontSize: '13px', margin: 0 }}>{interpretResult.error || '未知错误'}</p>
            </div>
          </div>
          <div className="bm-toolbar" style={{ marginTop: '20px' }}>
            <button
              type="button"
              onClick={() => goToStep('interpret')}
              className="bm-btn bm-btn-secondary"
            >
              <ChevronLeft size={14} />
              <span>返回上一步</span>
            </button>
            <button
              type="button"
              onClick={handleInterpret}
              disabled={loading}
              className="bm-btn bm-btn-primary"
            >
              {loading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <FileSearch size={14} />
              )}
              <span>重新解读</span>
            </button>
          </div>
        </>
      );
    }

    const tabs: Array<{ key: ResultTab; label: string; icon: React.ReactNode; badge?: string | number }> = [
      {
        key: 'key_points',
        label: '重点提炼（6大类具体点）',
        icon: <ListChecks size={15} />,
        badge: keyPoints ? keyPoints.summary.total_points : '待提炼',
      },
      {
        key: 'mandatory',
        label: '实质性要求与红线',
        icon: <Shield size={15} />,
        badge:
          effectiveMandatory && effectiveMandatory.totalCount > 0
            ? effectiveMandatory.totalCount
            : mandatoryData
              ? 0
              : '待扫描',
      },
      {
        key: 'scoring_matrix',
        label: '评分矩阵',
        icon: <BarChart3 size={15} />,
        badge: effectiveScoringMatrix ? `${effectiveScoringMatrix.rows.length}项` : 0,
      },
      {
        key: 'risk_alert',
        label: '风险预警',
        icon: <ShieldAlert size={15} />,
        badge: effectiveRiskData ? effectiveRiskData.total_risks ?? effectiveRiskData.risks?.length ?? 0 : 0,
      },
      {
        key: 'dimensions',
        label: '15维度全景',
        icon: <BookOpen size={15} />,
        badge: dimensionCount,
      },
    ];

    const anyBusy = loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading;

    const isTotalActive = activeTab === 'key_points' && quickFilter === 'all';
    const isStarActive =
      (activeTab === 'key_points' && quickFilter === 'star') ||
      (activeTab === 'mandatory' && mandatorySectionFilter === 'params' && mandatoryMarkerFilter === 'star');
    const isTriangleActive =
      (activeTab === 'key_points' && quickFilter === 'triangle') ||
      (activeTab === 'mandatory' && mandatorySectionFilter === 'params' && mandatoryMarkerFilter === 'triangle');
    const isRedlineActive =
      (activeTab === 'key_points' && quickFilter === 'redline') ||
      (activeTab === 'mandatory' && mandatorySectionFilter === 'disqualification');
    const isScoringActive = activeTab === 'scoring_matrix';
    const isRiskActive = activeTab === 'risk_alert';

    return (
      <div>
        {/* 顶部状态栏 + 操作工具栏（严格单一主按钮层级） */}
        <div
          className="bm-toolbar"
          style={{
            paddingBottom: '14px',
            marginBottom: '16px',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <CheckCircle2 size={17} color="var(--color-success)" />
            <h3 className="bm-section-title" style={{ fontSize: '15px' }}>
              全量招标重点解读工作台
            </h3>
            {parseResult?.text_length ? (
              <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
                全书 {parseResult.text_length.toLocaleString()} 字
              </span>
            ) : null}
            {interpretResult.warnings && interpretResult.warnings.length > 0 && (
              <span className="bm-badge bm-badge-warning" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {interpretResult.warnings.length} 条提示
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={handleInterpret}
              disabled={anyBusy}
              className="bm-btn bm-btn-primary bm-btn-sm"
            >
              {loading ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <RefreshCw size={13} />
              )}
              <span>重新全量解读</span>
            </button>

            <button
              type="button"
              onClick={handleExtractKeyPoints}
              disabled={anyBusy}
              className="bm-btn bm-btn-soft bm-btn-sm"
            >
              {kpLoading ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={13} />
              )}
              <span>单独刷新重点提炼</span>
            </button>

            <button
              type="button"
              onClick={() => handleExport('markdown')}
              disabled={exportingFormat !== null}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              {exportingFormat === 'markdown' ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={13} />
              )}
              <span>导出 Markdown</span>
            </button>

            <button
              type="button"
              onClick={() => handleExport('html')}
              disabled={exportingFormat !== null}
              className="bm-btn bm-btn-secondary bm-btn-sm"
            >
              {exportingFormat === 'html' ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={13} />
              )}
              <span>导出 HTML</span>
            </button>
          </div>
        </div>

        {/* 重跑全量解读时的内联进度条 */}
        {loading && taskInfo && (
          <div
            className="bm-callout bm-callout-info"
            style={{
              marginBottom: '16px',
              flexDirection: 'column',
              gap: '8px',
              padding: '12px 16px',
            }}
          >
            <div
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: '13px',
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                <span>{taskInfo.message || '正在重新执行全量深度解读...'}</span>
              </span>
              <span>{Math.round((taskInfo.progress || 0) * 100)}%</span>
            </div>
            <div
              style={{
                width: '100%',
                height: '6px',
                background: 'var(--color-primary-border)',
                borderRadius: '999px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.round((taskInfo.progress || 0) * 100)}%`,
                  height: '100%',
                  background: 'var(--color-primary)',
                  transition: 'width 0.4s ease',
                }}
              />
            </div>
          </div>
        )}

        {/* 6 张人因纯白核心指标概览卡片（去彩虹满铺，左侧 3px 语义色条） */}
        <div
          className="bm-kpi-grid"
          style={{
            gridTemplateColumns: 'repeat(auto-fit, minmax(172px, 1fr))',
            marginBottom: '18px',
          }}
        >
          {/* 1. 提炼总要点 */}
          <button
            type="button"
            onClick={() => {
              setActiveTab('key_points');
              setQuickFilter('all');
            }}
            className={`bm-kpi-card is-interactive bm-kpi-accent-primary${isTotalActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">提炼总要点</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-primary-light)', color: 'var(--color-primary)' }}
              >
                <Layers size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                color: kpiMetrics.totalPoints !== null ? 'var(--color-text)' : 'var(--color-text-muted)',
              }}
            >
              {kpiMetrics.totalPoints !== null ? kpiMetrics.totalPoints : '-'}
            </div>
            <div className="bm-kpi-meta">
              {kpiMetrics.totalPoints !== null ? '6大类条目级覆盖' : '点击下方一键提炼'}
            </div>
          </button>

          {/* 2. ★ 实质性废标参数 */}
          <button
            type="button"
            onClick={() => {
              if (keyPoints) {
                setActiveTab('key_points');
                setQuickFilter('star');
              } else {
                setActiveTab('mandatory');
                setMandatorySectionFilter('params');
                setMandatoryMarkerFilter('star');
              }
            }}
            className={`bm-kpi-card is-interactive bm-kpi-accent-danger${isStarActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">★ 实质性废标参数</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-danger-light)', color: 'var(--color-danger)' }}
              >
                <Star size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                color:
                  kpiMetrics.starCount !== null && kpiMetrics.starCount > 0
                    ? 'var(--color-danger)'
                    : kpiMetrics.starCount === 0
                      ? 'var(--color-text)'
                      : 'var(--color-text-muted)',
              }}
            >
              {kpiMetrics.starCount !== null ? kpiMetrics.starCount : '-'}
            </div>
            <div className="bm-kpi-meta">不满足将直接废标</div>
          </button>

          {/* 3. ▲ 重要技术参数 */}
          <button
            type="button"
            onClick={() => {
              if (keyPoints) {
                setActiveTab('key_points');
                setQuickFilter('triangle');
              } else {
                setActiveTab('mandatory');
                setMandatorySectionFilter('params');
                setMandatoryMarkerFilter('triangle');
              }
            }}
            className={`bm-kpi-card is-interactive bm-kpi-accent-warning${isTriangleActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">▲ 重要技术参数</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-warning-light)', color: 'var(--color-warning)' }}
              >
                <AlertTriangle size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                color:
                  kpiMetrics.triangleCount !== null && kpiMetrics.triangleCount > 0
                    ? 'var(--color-warning-hover)'
                    : kpiMetrics.triangleCount === 0
                      ? 'var(--color-text)'
                      : 'var(--color-text-muted)',
              }}
            >
              {kpiMetrics.triangleCount !== null ? kpiMetrics.triangleCount : '-'}
            </div>
            <div className="bm-kpi-meta">负偏离将重点扣分</div>
          </button>

          {/* 4. 资格与废标红线 */}
          <button
            type="button"
            onClick={() => {
              if (keyPoints) {
                setActiveTab('key_points');
                setQuickFilter('redline');
              } else {
                setActiveTab('mandatory');
                setMandatorySectionFilter('disqualification');
              }
            }}
            className={`bm-kpi-card is-interactive bm-kpi-accent-danger${isRedlineActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">资格与废标红线</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-danger-light)', color: 'var(--color-danger)' }}
              >
                <ShieldAlert size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                color:
                  kpiMetrics.disqCount !== null && kpiMetrics.disqCount > 0
                    ? 'var(--color-danger)'
                    : kpiMetrics.disqCount === 0
                      ? 'var(--color-text)'
                      : 'var(--color-text-muted)',
              }}
            >
              {kpiMetrics.disqCount !== null ? kpiMetrics.disqCount : '-'}
            </div>
            <div className="bm-kpi-meta">
              {kpiMetrics.qualTotalCount !== null
                ? `共 ${kpiMetrics.qualTotalCount} 条资格门槛`
                : '资格与符合性红线'}
            </div>
          </button>

          {/* 5. 评分细则（项/分） */}
          <button
            type="button"
            onClick={() => setActiveTab('scoring_matrix')}
            className={`bm-kpi-card is-interactive bm-kpi-accent-success${isScoringActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">评分细则（项/分）</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-success-light)', color: 'var(--color-success)' }}
              >
                <Award size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                fontSize: '20px',
                color: kpiMetrics.scoringCount > 0 ? 'var(--color-text)' : 'var(--color-text-muted)',
              }}
            >
              {kpiMetrics.scoringCount} 项
              <span
                style={{
                  fontSize: '13px',
                  fontWeight: 600,
                  marginLeft: '5px',
                  color: kpiMetrics.scoringTotal > 0 ? 'var(--color-success)' : 'var(--color-text-muted)',
                }}
              >
                / {formatScore(kpiMetrics.scoringTotal)}分
              </span>
            </div>
            <div className="bm-kpi-meta">点击查看评分矩阵</div>
          </button>

          {/* 6. 排他/高风险预警 */}
          <button
            type="button"
            onClick={() => setActiveTab('risk_alert')}
            className={`bm-kpi-card is-interactive bm-kpi-accent-warning${isRiskActive ? ' is-active' : ''}`}
          >
            <div className="bm-kpi-head">
              <span className="bm-kpi-label">排他/高风险预警</span>
              <span
                className="bm-kpi-icon"
                style={{ background: 'var(--color-warning-light)', color: 'var(--color-warning)' }}
              >
                <Flag size={14} />
              </span>
            </div>
            <div
              className="bm-kpi-value"
              style={{
                color:
                  kpiMetrics.highRiskCount > 0
                    ? 'var(--color-warning-hover)'
                    : 'var(--color-text-secondary)',
              }}
            >
              {kpiMetrics.highRiskCount}
            </div>
            <div className="bm-kpi-meta">致命及高风险条款</div>
          </button>
        </div>

        {/* 5 个结果视图切换标签页（统一 .bm-tabs-underline） */}
        <div
          className="bm-tabs-underline"
          role="tablist"
          aria-label="招标解读结果视图"
          style={{ marginBottom: '18px' }}
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.key)}
                className={`bm-tab-underline${active ? ' is-active' : ''}`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge !== undefined && <span className="bm-tab-count">{tab.badge}</span>}
              </button>
            );
          })}
        </div>

        {/* 当前激活标签页主体内容 */}
        {activeTab === 'key_points' && renderKeyPointsTab()}
        {activeTab === 'mandatory' && renderMandatoryTab()}
        {activeTab === 'scoring_matrix' && renderScoringMatrixTab()}
        {activeTab === 'risk_alert' && renderRiskAlertTab()}
        {activeTab === 'dimensions' && renderDimensionsTab()}

        {/* 底部步骤导航 */}
        <div
          className="bm-toolbar"
          style={{
            marginTop: '22px',
            paddingTop: '14px',
            borderTop: '1px solid var(--color-border)',
          }}
        >
          <button
            type="button"
            onClick={() => goToStep('interpret')}
            className="bm-btn bm-btn-secondary bm-btn-sm"
          >
            <ChevronLeft size={14} />
            <span>返回上一步</span>
          </button>
          <div style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
            重点提炼、实质性要求与评分矩阵已持久化，将自动同步至「Step 2 投标生成」与「标书合规审查」
          </div>
        </div>
      </div>
    );
  };

  if (!selectedProjectId) {
    return (
      <div className="bm-page">
        <div style={{ marginBottom: '-16px' }}>
          <StepHeader
            step={1}
            title="招标解读"
            subtitle="上传并深度解读招标文件，提炼实质性红线、评分矩阵与风险要点"
            color="#2563eb"
            nextPath="/generate"
            nextLabel="下一步：投标生成"
          />
        </div>

        <div className="bm-card bm-empty" style={{ padding: '56px 24px' }}>
          <AlertCircle size={32} color="var(--color-warning)" style={{ marginBottom: '12px' }} />
          <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
            请先新建或选择一个投标项目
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
            招标文件必须归属到具体的投标项目下才能上传、解析与解读。请先前往工作台或顶部项目栏创建/选择项目。
          </p>
          <button
            type="button"
            onClick={() => navigate('/dashboard')}
            className="bm-btn bm-btn-primary"
          >
            <span>前往工作台新建/选择项目</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="bm-page">
      <div style={{ marginBottom: '-16px' }}>
        <StepHeader
          step={1}
          title="招标解读"
          subtitle="上传并深度解读招标文件，提炼实质性红线、评分矩阵与风险要点"
          color="#2563eb"
          nextPath="/generate"
          nextLabel="下一步：投标生成"
        />
      </div>

      {/* 子步骤轻量分段切换（克制低噪，不与 StepHeader 争抢焦点） */}
      <div className="bm-toolbar">
        <div className="bm-segmented" role="tablist" aria-label="招标解读子步骤">
          {STEP_CONFIG.map((step, i) => {
            const isCurrent = i === stepIndex;
            const reachableMax = Math.max(stepIndex, maxReachableStepIndex);
            const isReachable = !loading && !restoring && i <= reachableMax;
            const isDone = isStepCompleted(step.key);
            const canClick = isReachable && !isCurrent;
            const Icon = step.icon;
            return (
              <button
                key={step.key}
                type="button"
                role="tab"
                aria-selected={isCurrent}
                disabled={!isReachable && !isCurrent}
                onClick={() => canClick && goToStep(step.key)}
                title={
                  isCurrent
                    ? `当前步骤：${step.label}`
                    : canClick
                      ? `点击切换到「${step.label}」`
                      : loading || restoring
                        ? '正在处理中，请稍候'
                        : '请先完成前置步骤'
                }
                className={`bm-segmented-item${isCurrent ? ' is-active' : ''}`}
                style={{
                  cursor: canClick ? 'pointer' : isCurrent ? 'default' : 'not-allowed',
                }}
              >
                {!isCurrent && isDone ? (
                  <CheckCircle2 size={14} color="var(--color-success)" />
                ) : (
                  <Icon size={14} />
                )}
                <span>{step.label}</span>
              </button>
            );
          })}
        </div>

        {documents.length > 0 && (
          <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
            已关联 {documents.length} 份招标文档
            {parseResult?.text_length ? ` · ${parseResult.text_length.toLocaleString()} 字` : ''}
          </span>
        )}
      </div>

      <div className="bm-card bm-card-pad">
        {restoring ? (
          <div className="bm-empty">
            <Loader2
              size={28}
              color="var(--color-primary)"
              style={{ animation: 'spin 1s linear infinite', marginBottom: '12px' }}
            />
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0 }}>
              正在恢复项目状态...
            </p>
          </div>
        ) : (
          currentStep === 'upload' && (
            <>
              <div
                style={{
                  border: `1.5px dashed ${dragOver ? 'var(--color-primary)' : 'var(--color-border-strong)'}`,
                  borderRadius: 'var(--radius-lg)',
                  padding: '38px 24px',
                  textAlign: 'center',
                  cursor: 'pointer',
                  background: dragOver ? 'var(--color-primary-light)' : 'var(--color-surface-subtle)',
                  transition: 'all var(--transition-fast)',
                }}
                onClick={() => document.getElementById('file-input')?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const newFiles = Array.from(e.dataTransfer.files);
                  setFiles((prev) => [...prev, ...newFiles]);
                }}
              >
                <div
                  style={{
                    width: '44px',
                    height: '44px',
                    borderRadius: '11px',
                    background: 'var(--color-surface)',
                    border: '1px solid var(--color-border)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    marginBottom: '12px',
                  }}
                >
                  <Upload size={20} color="var(--color-primary)" />
                </div>
                <p style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', margin: 0 }}>
                  点击或拖拽上传招标文件
                </p>
                <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginTop: '6px' }}>
                  支持 PDF / DOCX / DOC / TXT 格式，可同时选择多个文件
                </p>
                <input
                  id="file-input"
                  type="file"
                  accept=".pdf,.docx,.doc,.txt,.wps,.md"
                  multiple
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const newFiles = Array.from(e.target.files || []);
                    setFiles((prev) => [...prev, ...newFiles]);
                    e.target.value = '';
                  }}
                />
              </div>

              {files.length > 0 && (
                <div style={{ marginTop: '16px' }}>
                  <div className="bm-toolbar" style={{ marginBottom: '8px' }}>
                    <h4 style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', margin: 0 }}>
                      待上传文件 ({files.length})
                    </h4>
                    <button
                      type="button"
                      onClick={() => setFiles([])}
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                      style={{ color: 'var(--color-danger)' }}
                    >
                      清空全部
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {files.map((f, i) => (
                      <div
                        key={i}
                        style={{
                          padding: '9px 12px',
                          background: 'var(--color-surface-subtle)',
                          borderRadius: 'var(--radius-md)',
                          border: '1px solid var(--color-border)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '10px',
                        }}
                      >
                        <File size={15} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                        <span style={{ flex: 1, fontSize: '13px', color: 'var(--color-text)' }}>{f.name}</span>
                        <span
                          style={{
                            fontSize: '12px',
                            color: 'var(--color-text-secondary)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {formatFileSize(f.size)}
                        </span>
                        <button
                          type="button"
                          aria-label={`移除 ${f.name}`}
                          onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                          className="bm-btn bm-btn-ghost bm-btn-icon bm-btn-sm"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleUpload}
                    disabled={loading || !selectedProjectId}
                    className="bm-btn bm-btn-primary bm-btn-lg"
                    style={{ marginTop: '12px', width: '100%' }}
                  >
                    {loading ? (
                      <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Upload size={15} />
                    )}
                    <span>{loading ? '上传中...' : `上传 ${files.length} 个文件`}</span>
                  </button>
                </div>
              )}

              {documents.length > 0 && (
                <div
                  style={{
                    marginTop: '18px',
                    padding: '14px 16px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  <div className="bm-toolbar" style={{ marginBottom: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <CheckCircle2 size={15} color="var(--color-success)" />
                      <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)' }}>
                        已上传 {documents.length} 个文件
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => goToStep('parse')}
                        className={`bm-btn bm-btn-sm ${
                          files.length === 0 && !hasInterpretResult ? 'bm-btn-primary' : 'bm-btn-secondary'
                        }`}
                      >
                        <span>前往解析文件</span>
                        <ChevronRight size={14} />
                      </button>
                      {hasInterpretResult && (
                        <button
                          type="button"
                          onClick={() => goToStep('done')}
                          className={`bm-btn bm-btn-sm ${files.length === 0 ? 'bm-btn-primary' : 'bm-btn-soft'}`}
                        >
                          <CheckCircle2 size={14} />
                          <span>返回解读结果</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {documents.map((d) => (
                      <div
                        key={d.id}
                        style={{
                          fontSize: '12.5px',
                          color: 'var(--color-text-body)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <FileText size={13} color="var(--color-text-secondary)" />
                        <span>{d.file_name}</span>
                        <span style={{ color: 'var(--color-text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                          ({formatFileSize(d.file_size)})
                        </span>
                        {d.parsed && <span className="bm-badge bm-badge-success">已解析</span>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )
        )}

        {!restoring && currentStep === 'parse' && (
          <>
            <div style={{ marginBottom: '16px' }}>
              <h4 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '10px' }}>
                已上传文件 ({documents.length})
              </h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {documents.map((d) => (
                  <div
                    key={d.id}
                    style={{
                      padding: '10px 14px',
                      background: 'var(--color-surface)',
                      borderRadius: 'var(--radius-md)',
                      border: '1px solid var(--color-border)',
                      borderLeft: `3px solid ${d.parsed ? 'var(--color-success)' : 'var(--color-border-strong)'}`,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                    }}
                  >
                    <FileText
                      size={17}
                      color={d.parsed ? 'var(--color-success)' : 'var(--color-primary)'}
                      style={{ flexShrink: 0 }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text)' }}>
                        {d.file_name}
                      </div>
                      <div
                        style={{
                          fontSize: '12px',
                          color: 'var(--color-text-secondary)',
                          marginTop: '2px',
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {formatFileSize(d.file_size)}
                      </div>
                    </div>
                    <span className={`bm-badge ${d.parsed ? 'bm-badge-success' : 'bm-badge-neutral'}`}>
                      {d.parsed ? '已解析' : '待解析'}
                    </span>
                    <button
                      type="button"
                      onClick={() => handlePreviewDoc(d.id, d.file_name)}
                      className="bm-btn bm-btn-secondary bm-btn-sm"
                    >
                      <Eye size={13} />
                      <span>预览</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {loading ? (
              <div className="bm-empty" style={{ padding: '36px 20px' }}>
                <Loader2
                  size={30}
                  color="var(--color-primary)"
                  style={{ animation: 'spin 1s linear infinite', marginBottom: '12px' }}
                />
                <p style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text)', margin: 0 }}>
                  正在解析文件，提取文本和表格...
                </p>
                {taskInfo && (
                  <div style={{ width: '100%', maxWidth: '420px', marginTop: '14px' }}>
                    <div
                      style={{
                        height: '6px',
                        background: 'var(--color-surface-muted)',
                        borderRadius: '999px',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${Math.round((taskInfo.progress || 0) * 100)}%`,
                          height: '100%',
                          background: 'var(--color-primary)',
                          transition: 'width 0.5s',
                        }}
                      />
                    </div>
                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '6px' }}>
                      {taskInfo.message || '处理中...'}
                    </p>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '10px' }}>
                  大文件解析可能需要几分钟，可离开本页，任务在后台继续执行
                </p>
              </div>
            ) : parseResult ? (
              <div>
                <div className="bm-callout bm-callout-success" style={{ marginBottom: '16px' }}>
                  <CheckCircle2 size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 18px' }}>
                    <span style={{ fontWeight: 600 }}>文件解析完成</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      文本长度：{parseResult.text_length?.toLocaleString()} 字
                    </span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>表格数：{parseResult.tables_count}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>章节数：{parseResult.sections_count}</span>
                  </div>
                </div>

                {parseResult.sections && parseResult.sections.length > 0 && (
                  <div style={{ marginBottom: '16px' }}>
                    <h4 style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '8px' }}>
                      章节结构
                    </h4>
                    <div
                      style={{
                        background: 'var(--color-surface-subtle)',
                        borderRadius: 'var(--radius-md)',
                        padding: '12px 14px',
                        border: '1px solid var(--color-border)',
                        maxHeight: '220px',
                        overflow: 'auto',
                      }}
                    >
                      {parseResult.sections.map((s, i) => (
                        <div
                          key={i}
                          style={{
                            paddingLeft: `${(s.level - 1) * 18}px`,
                            fontSize: '13px',
                            lineHeight: 1.65,
                            color: 'var(--color-text-body)',
                          }}
                        >
                          <span
                            style={{
                              color: 'var(--color-primary)',
                              fontWeight: 600,
                              fontSize: '12px',
                              marginRight: '6px',
                              fontFamily: 'var(--font-mono)',
                            }}
                          >
                            H{s.level}
                          </span>
                          {s.title}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => goToStep('upload')}
                    className="bm-btn bm-btn-secondary"
                  >
                    <ChevronLeft size={14} />
                    <span>重新上传</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleParse}
                    className="bm-btn bm-btn-soft"
                  >
                    <span>重新解析</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => goToStep('interpret')}
                    className={`bm-btn ${hasInterpretResult ? 'bm-btn-secondary' : 'bm-btn-primary'}`}
                  >
                    <span>前往 AI 解读</span>
                    <ChevronRight size={14} />
                  </button>
                  {hasInterpretResult && (
                    <button
                      type="button"
                      onClick={() => goToStep('done')}
                      className="bm-btn bm-btn-primary"
                    >
                      <CheckCircle2 size={14} />
                      <span>返回解读结果</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="bm-empty" style={{ padding: '32px 20px' }}>
                <FileText size={30} color="var(--color-text-muted)" style={{ marginBottom: '10px' }} />
                <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
                  文件已上传，点击下方按钮开始解析
                </p>
                <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => goToStep('upload')}
                    className="bm-btn bm-btn-secondary"
                  >
                    <ChevronLeft size={14} />
                    <span>继续上传</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleParse}
                    className="bm-btn bm-btn-primary"
                  >
                    <FileSearch size={15} />
                    <span>开始解析</span>
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {!restoring && currentStep === 'interpret' && (
          <>
            {parseResult && (
              <div className="bm-callout bm-callout-success" style={{ marginBottom: '16px' }}>
                <CheckCircle2 size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  解析完成：{parseResult.text_length?.toLocaleString()} 字 · {parseResult.tables_count} 表格 ·{' '}
                  {parseResult.sections_count} 章节
                </span>
              </div>
            )}

            <div style={{ marginBottom: '16px' }}>
              <h4 style={{ fontSize: '13px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '8px' }}>
                已解析文件
              </h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {documents
                  .filter((d) => d.parsed)
                  .map((d) => (
                    <div
                      key={d.id}
                      style={{
                        padding: '9px 12px',
                        background: 'var(--color-surface-subtle)',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                      }}
                    >
                      <FileText size={15} color="var(--color-success)" style={{ flexShrink: 0 }} />
                      <span style={{ flex: 1, fontSize: '13px', color: 'var(--color-text)' }}>{d.file_name}</span>
                      <button
                        type="button"
                        onClick={() => handlePreviewDoc(d.id, d.file_name)}
                        className="bm-btn bm-btn-secondary bm-btn-sm"
                      >
                        <Eye size={13} />
                        <span>查看内容</span>
                      </button>
                    </div>
                  ))}
              </div>
            </div>

            {loading ? (
              <div className="bm-empty" style={{ padding: '36px 20px' }}>
                <Loader2
                  size={30}
                  color="var(--color-primary)"
                  style={{ animation: 'spin 1s linear infinite', marginBottom: '12px' }}
                />
                <p style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text)', margin: 0 }}>
                  正在进行全量 AI 解读（15维度 + 6大类重点提炼），请稍候...
                </p>
                {taskInfo && (
                  <div style={{ width: '100%', maxWidth: '420px', marginTop: '14px' }}>
                    <div
                      style={{
                        height: '6px',
                        background: 'var(--color-surface-muted)',
                        borderRadius: '999px',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${Math.round((taskInfo.progress || 0) * 100)}%`,
                          height: '100%',
                          background: 'var(--color-primary)',
                          transition: 'width 0.5s',
                        }}
                      />
                    </div>
                    <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', marginTop: '6px' }}>
                      {taskInfo.message || '处理中...'}
                    </p>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '10px' }}>
                  此过程可能需要 1-3 分钟；重跑解读会非破坏合并，不会丢失已提取的关键信息
                </p>
              </div>
            ) : (
              <div className="bm-empty" style={{ padding: '28px 20px' }}>
                <FileSearch size={30} color="var(--color-primary)" style={{ marginBottom: '10px' }} />
                <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '18px' }}>
                  文件解析完成，点击下方按钮执行全书深度 AI 重点解读
                </p>
                <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => goToStep('parse')}
                    className="bm-btn bm-btn-secondary"
                  >
                    <ChevronLeft size={14} />
                    <span>返回解析</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleInterpret}
                    className={`bm-btn ${hasInterpretResult ? 'bm-btn-soft' : 'bm-btn-primary'}`}
                  >
                    <FileSearch size={15} />
                    <span>{hasInterpretResult ? '重新全量 AI 解读' : '开始全量 AI 解读'}</span>
                  </button>
                  {hasInterpretResult && (
                    <button
                      type="button"
                      onClick={() => goToStep('done')}
                      className="bm-btn bm-btn-primary"
                    >
                      <CheckCircle2 size={15} />
                      <span>返回完成页（查看解读结果）</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {!restoring && currentStep === 'done' && renderDoneWorkbench()}

        {notices.length > 0 && (
          <div
            className="bm-callout bm-callout-warning"
            style={{ marginTop: '16px', flexDirection: 'column', gap: '4px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
              <AlertCircle size={15} />
              <span>提示（{notices.length}）</span>
            </div>
            {notices.map((n, i) => (
              <div key={i} style={{ paddingLeft: '21px', fontSize: '13px' }}>
                {n}
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="bm-callout bm-callout-danger" style={{ marginTop: '16px' }}>
            <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>{error}</span>
          </div>
        )}
      </div>

      {previewDoc && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.45)',
            backdropFilter: 'blur(2px)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '20px',
          }}
          onClick={() => setPreviewDoc(null)}
        >
          <div
            className="bm-popover"
            style={{
              width: '100%',
              maxWidth: '900px',
              maxHeight: '85vh',
              display: 'flex',
              flexDirection: 'column',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '14px 18px',
                borderBottom: '1px solid var(--color-border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                <FileText size={17} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span
                  style={{
                    fontSize: '15px',
                    fontWeight: 600,
                    color: 'var(--color-text)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {previewDoc.name}
                </span>
              </div>
              <button
                type="button"
                aria-label="关闭预览"
                onClick={() => setPreviewDoc(null)}
                className="bm-btn bm-btn-ghost bm-btn-icon bm-btn-sm"
              >
                <X size={17} />
              </button>
            </div>
            {Object.keys(previewDoc.metadata).length > 0 && (
              <div
                style={{
                  padding: '10px 18px',
                  background: 'var(--color-surface-subtle)',
                  borderBottom: '1px solid var(--color-border)',
                  display: 'flex',
                  gap: '8px',
                  flexWrap: 'wrap',
                }}
              >
                {Object.entries(previewDoc.metadata).map(([k, v]) => (
                  <span key={k} className="bm-badge bm-badge-neutral">
                    {k}: {String(v)}
                  </span>
                ))}
              </div>
            )}
            <div style={{ flex: 1, overflow: 'auto', padding: '18px 20px' }}>
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: '13px',
                  lineHeight: 1.75,
                  color: 'var(--color-text-body)',
                  margin: 0,
                  fontFamily: 'inherit',
                }}
              >
                {previewDoc.content}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
