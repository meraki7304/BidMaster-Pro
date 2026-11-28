import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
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
  { label: string; color: string; bg: string; border: string; badgeBg: string }
> = {
  critical: { label: '致命风险', color: '#b91c1c', bg: '#fef2f2', border: '#fecaca', badgeBg: '#fee2e2' },
  high: { label: '高风险', color: '#c2410c', bg: '#fff7ed', border: '#fed7aa', badgeBg: '#ffedd5' },
  medium: { label: '中风险', color: '#b45309', bg: '#fffbeb', border: '#fde68a', badgeBg: '#fef3c7' },
  low: { label: '低风险', color: '#047857', bg: '#ecfdf5', border: '#a7f3d0', badgeBg: '#d1fae5' },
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
    <div style={{ position: 'relative' }}>
      <button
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
          padding: '16px',
          borderRadius: '8px',
          fontSize: '12px',
          overflow: 'auto',
          maxHeight: maxheight,
          border: '1px solid var(--color-border)',
          paddingRight: '60px',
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
  const [files, setFiles] = useState<File[]>([]);
  const { currentProjectId, projects } = useAppStore();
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
      return <span style={{ color: '#94a3b8', fontStyle: 'italic' }}>未提及</span>;
    }
    if (typeof value === 'string') {
      return <span>{value}</span>;
    }
    if (typeof value === 'number') {
      return <span>{value}</span>;
    }
    if (typeof value === 'boolean') {
      return <span>{value ? '是' : '否'}</span>;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return <span style={{ color: '#94a3b8', fontStyle: 'italic' }}>无</span>;
      }
      if (typeof value[0] === 'string') {
        return (
          <ul style={{ margin: 0, paddingLeft: '16px', lineHeight: 1.8 }}>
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
                background: '#f8fafc',
                padding: '8px 10px',
                borderRadius: '6px',
                border: '1px solid #e2e8f0',
                fontSize: '12px',
              }}
            >
              {typeof item === 'object' && item !== null ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
                  {Object.entries(item as Record<string, unknown>).map(([k, v]) => (
                    <span key={k}>
                      <strong style={{ color: '#475569' }}>{FIELD_LABELS[k] || k}:</strong>{' '}
                      {v === null || v === undefined ? (
                        <span style={{ color: '#94a3b8' }}>-</span>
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
    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
      <tbody>
        {Object.entries(fields)
          .filter(([k]) => !k.startsWith('_'))
          .map(([key, value]) => (
            <tr key={key} style={{ borderBottom: '1px solid #f1f5f9' }}>
              <td
                style={{
                  padding: '8px 12px',
                  color: '#64748b',
                  fontWeight: 500,
                  whiteSpace: 'nowrap',
                  verticalAlign: 'top',
                  width: '140px',
                }}
              >
                {FIELD_LABELS[key] || key}
              </td>
              <td style={{ padding: '8px 12px', color: '#1e293b' }}>{renderValue(value)}</td>
            </tr>
          ))}
      </tbody>
    </table>
  );

  const renderDimensionsTab = () => {
    const rawJsonSection = (
      <details style={{ marginTop: '20px' }}>
        <summary
          style={{
            cursor: 'pointer',
            fontSize: '13px',
            color: 'var(--color-text-secondary)',
            padding: '8px 0',
            fontWeight: 500,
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
            style={{
              padding: '40px 24px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed var(--color-border)',
            }}
          >
            <BookOpen size={32} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              暂无 15 维度全景数据
            </div>
            <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '16px' }}>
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
            gap: '16px',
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
                style={{
                  borderRadius: '10px',
                  border: `1px solid ${hasError ? '#fecaca' : hasData ? '#e2e8f0' : '#f1f5f9'}`,
                  background: hasError ? '#fef2f2' : 'white',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    padding: '10px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    background: hasError ? '#fef2f2' : `${meta.color}0a`,
                    borderBottom: `1px solid ${hasError ? '#fecaca' : '#e2e8f0'}`,
                  }}
                >
                  <Icon size={15} color={meta.color} />
                  <span style={{ fontWeight: 600, fontSize: '14px', color: '#1e293b' }}>
                    {meta.label}
                  </span>
                  {!hasData && !hasError && (
                    <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: 'auto' }}>
                      暂无数据
                    </span>
                  )}
                  {hasError && (
                    <span style={{ fontSize: '11px', color: '#dc2626', marginLeft: 'auto' }}>
                      解读失败
                    </span>
                  )}
                </div>
                <div style={{ padding: '4px 0' }}>
                  {hasError ? (
                    <div style={{ padding: '10px 14px', fontSize: '13px', color: '#dc2626' }}>
                      {String((value as Record<string, unknown>).error)}
                    </div>
                  ) : hasData ? (
                    renderDimensionFields(value as Record<string, unknown>)
                  ) : (
                    <div
                      style={{
                        padding: '16px',
                        textAlign: 'center',
                        fontSize: '13px',
                        color: '#94a3b8',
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
      <div
        id={`kp-sec-${key}`}
        key={key}
        style={{
          borderRadius: '10px',
          border: '1px solid var(--color-border)',
          background: 'white',
          overflow: 'hidden',
          marginBottom: '16px',
          boxShadow: '0 1px 2px rgba(15, 23, 42, 0.03)',
        }}
      >
        <div
          onClick={() => toggleSection(key)}
          style={{
            padding: '12px 16px',
            background: `${accentColor}09`,
            borderBottom: isCollapsed ? 'none' : '1px solid #e2e8f0',
            borderLeft: `4px solid ${accentColor}`,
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
              <ChevronRight size={16} color="#64748b" />
            ) : (
              <ChevronDown size={16} color="#64748b" />
            )}
            {icon}
            <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>{title}</span>
            <span
              style={{
                fontSize: '12px',
                fontWeight: 600,
                padding: '1px 8px',
                borderRadius: '999px',
                background: `${accentColor}1a`,
                color: accentColor,
              }}
            >
              {count} 条
            </span>
            <span style={{ fontSize: '12px', color: '#64748b' }}>{subtitle}</span>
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
              <div style={{ padding: '20px', textAlign: 'center', fontSize: '13px', color: '#94a3b8' }}>
                招标文件中未识别到此类具体条款
              </div>
            ) : (
              body
            )}
          </div>
        )}
      </div>
    );
  };

  const renderKeyPointsTab = () => {
    if (!keyPoints) {
      return (
        <div
          style={{
            padding: '44px 28px',
            borderRadius: '12px',
            border: '1px solid #bfdbfe',
            background: 'linear-gradient(135deg, #eff6ff 0%, #f8fafc 100%)',
            textAlign: 'center',
          }}
        >
          <div
            style={{
              width: '54px',
              height: '54px',
              borderRadius: '14px',
              background: '#dbeafe',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              margin: '0 auto 14px',
            }}
          >
            <Sparkles size={26} color="var(--color-primary)" />
          </div>
          <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', marginBottom: '8px' }}>
            尚未生成「6 大类招标重点提炼」
          </h3>
          <p
            style={{
              fontSize: '13px',
              color: '#475569',
              maxWidth: '580px',
              margin: '0 auto 20px',
              lineHeight: 1.7,
            }}
          >
            系统将对全书招标文本执行确定性扫描与主题深挖，不漏提任何一条{' '}
            <strong style={{ color: '#dc2626' }}>★ 实质性废标参数</strong>、
            <strong style={{ color: '#b45309' }}>▲ 重要参数</strong>、资格红线、评分细则、商务合同硬指标、签署递交要求与排他风险点。
          </p>
          <button
            onClick={handleExtractKeyPoints}
            disabled={kpLoading || loading}
            style={{
              padding: '11px 26px',
              background: 'var(--color-primary)',
              color: 'white',
              border: 'none',
              borderRadius: '8px',
              cursor: kpLoading || loading ? 'not-allowed' : 'pointer',
              fontSize: '14px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              boxShadow: '0 4px 12px rgba(26, 86, 219, 0.25)',
              opacity: kpLoading || loading ? 0.7 : 1,
            }}
          >
            {kpLoading ? (
              <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Sparkles size={16} />
            )}
            {kpLoading ? '正在全书提炼 6 大类具体要点（约需 30-90 秒）...' : '立即提炼 6 大类具体要点'}
          </button>
          {dimensions && (
            <div style={{ marginTop: '14px', fontSize: '12px', color: '#64748b' }}>
              您也可以先切换至「15维度全景」查看历史已解读的基础维度信息
            </div>
          )}
        </div>
      );
    }

    const quickFilterOptions: Array<{
      key: QuickFilter;
      label: string;
      activeColor: string;
      activeBg: string;
    }> = [
      { key: 'all', label: `全部 (${keyPoints.summary.total_points})`, activeColor: '#1d4ed8', activeBg: '#dbeafe' },
      {
        key: 'star',
        label: `仅看 ★ 实质性废标 (${keyPoints.summary.star_mandatory_count})`,
        activeColor: '#dc2626',
        activeBg: '#fee2e2',
      },
      {
        key: 'triangle',
        label: `仅看 ▲ 重要参数 (${keyPoints.summary.triangle_important_count})`,
        activeColor: '#b45309',
        activeBg: '#fef3c7',
      },
      {
        key: 'redline',
        label: '仅看红线/高风险',
        activeColor: '#be123c',
        activeBg: '#ffe4e6',
      },
      {
        key: 'evidence',
        label: '需提供佐证材料',
        activeColor: '#4338ca',
        activeBg: '#e0e7ff',
      },
    ];

    const isFiltered = searchQuery.trim() !== '' || quickFilter !== 'all';

    return (
      <div>
        {/* 搜索 + 快捷筛选 + 锚点跳转工具条 */}
        <div
          style={{
            background: '#f8fafc',
            border: '1px solid var(--color-border)',
            borderRadius: '10px',
            padding: '14px 16px',
            marginBottom: '18px',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
              marginBottom: '10px',
            }}
          >
            <div style={{ position: 'relative', flex: '1 1 280px', minWidth: '220px' }}>
              <Search
                size={15}
                color="#94a3b8"
                style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)' }}
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="按条款号、设备模块、参数指标、证明材料或风险内容实时过滤..."
                style={{
                  width: '100%',
                  padding: '8px 32px 8px 34px',
                  borderRadius: '7px',
                  border: '1px solid #cbd5e1',
                  background: 'white',
                  fontSize: '13px',
                  color: '#0f172a',
                  outline: 'none',
                }}
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  title="清空搜索"
                  style={{
                    position: 'absolute',
                    right: '8px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: '#94a3b8',
                    display: 'flex',
                    alignItems: 'center',
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>

            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              {quickFilterOptions.map((opt) => {
                const active = quickFilter === opt.key;
                return (
                  <button
                    key={opt.key}
                    onClick={() => setQuickFilter(opt.key)}
                    style={{
                      padding: '6px 11px',
                      borderRadius: '999px',
                      fontSize: '12px',
                      fontWeight: active ? 600 : 500,
                      cursor: 'pointer',
                      border: `1px solid ${active ? opt.activeColor : '#cbd5e1'}`,
                      background: active ? opt.activeBg : 'white',
                      color: active ? opt.activeColor : '#475569',
                      transition: 'all 0.15s',
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
              paddingTop: '10px',
              borderTop: '1px dashed #e2e8f0',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '12px', color: '#64748b', marginRight: '2px' }}>分类跳转:</span>
              {KP_SECTIONS.map((sec) => {
                const cnt = kpSectionCounts[sec.key];
                const disabled = isFiltered && cnt === 0;
                return (
                  <button
                    key={sec.key}
                    onClick={() => !disabled && jumpToKpSection(sec.key)}
                    disabled={disabled}
                    style={{
                      padding: '3px 9px',
                      borderRadius: '6px',
                      fontSize: '12px',
                      cursor: disabled ? 'default' : 'pointer',
                      border: '1px solid #e2e8f0',
                      background: disabled ? '#f1f5f9' : 'white',
                      color: disabled ? '#94a3b8' : '#334155',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                    }}
                  >
                    <span
                      style={{
                        width: '6px',
                        height: '6px',
                        borderRadius: '50%',
                        background: disabled ? '#cbd5e1' : sec.color,
                      }}
                    />
                    {sec.shortLabel}
                    <span style={{ fontSize: '11px', color: disabled ? '#94a3b8' : sec.color, fontWeight: 600 }}>
                      {cnt}
                    </span>
                  </button>
                );
              })}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {isFiltered && (
                <span style={{ fontSize: '12px', color: '#475569' }}>
                  命中 <strong>{filteredKeyPoints.totalMatches}</strong> 条
                </span>
              )}
              <button
                onClick={() => setAllSectionsCollapsed(false)}
                style={{
                  padding: '3px 8px',
                  fontSize: '12px',
                  background: 'white',
                  border: '1px solid #cbd5e1',
                  borderRadius: '5px',
                  cursor: 'pointer',
                  color: '#475569',
                }}
              >
                全部展开
              </button>
              <button
                onClick={() => setAllSectionsCollapsed(true)}
                style={{
                  padding: '3px 8px',
                  fontSize: '12px',
                  background: 'white',
                  border: '1px solid #cbd5e1',
                  borderRadius: '5px',
                  cursor: 'pointer',
                  color: '#475569',
                }}
              >
                全部折叠
              </button>
            </div>
          </div>
        </div>

        {/* 搜索/筛选零命中提示 */}
        {isFiltered && filteredKeyPoints.totalMatches === 0 && (
          <div
            style={{
              padding: '36px 20px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed #cbd5e1',
              marginBottom: '16px',
            }}
          >
            <Search size={28} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              未匹配到符合条件的要点条目
            </div>
            <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '14px' }}>
              当前关键词「{searchQuery || '无'}」或筛选标签下无记录，可重置筛选查看全部 {keyPoints.summary.total_points} 条要点。
            </p>
            <button
              onClick={() => {
                setSearchQuery('');
                setQuickFilter('all');
              }}
              style={{
                padding: '6px 16px',
                background: 'white',
                border: '1px solid var(--color-primary)',
                color: 'var(--color-primary)',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '12px',
                fontWeight: 500,
              }}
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
          '#dc2626',
          <Star size={16} color="#dc2626" />,
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '140px' }}>
                    条款号 / 级别
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '150px' }}>
                    所属模块
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                    具体参数与指标要求
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '210px' }}>
                    所需检测报告 / 佐证材料
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.mandatory_technical.map((item, idx) => {
                  const isStar = item.level === 'star' || item.marker?.includes('★');
                  const isTriangle = !isStar && (item.level === 'triangle' || item.marker?.includes('▲'));
                  const rowBg = isStar ? '#fff7f7' : isTriangle ? '#fffdf5' : idx % 2 === 1 ? '#fafbfc' : 'white';
                  return (
                    <tr
                      key={item.id || idx}
                      style={{
                        background: rowBg,
                        borderBottom: '1px solid #f1f5f9',
                        verticalAlign: 'top',
                      }}
                    >
                      <td style={{ padding: '11px 12px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', alignItems: 'flex-start' }}>
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '2px 8px',
                              borderRadius: '4px',
                              background: isStar ? '#fee2e2' : isTriangle ? '#fef3c7' : '#f1f5f9',
                              color: isStar ? '#dc2626' : isTriangle ? '#b45309' : '#475569',
                              border: `1px solid ${isStar ? '#fca5a5' : isTriangle ? '#fcd34d' : '#e2e8f0'}`,
                            }}
                          >
                            {isStar ? '★ 实质性废标' : isTriangle ? '▲ 重要参数' : '一般参数'}
                          </span>
                          {item.clause_no && (
                            <span
                              style={{
                                fontSize: '11px',
                                padding: '1px 6px',
                                borderRadius: '4px',
                                background: '#f1f5f9',
                                color: '#334155',
                                fontFamily: 'monospace',
                              }}
                            >
                              {item.clause_no}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '11px 12px' }}>
                        <span
                          style={{
                            display: 'inline-block',
                            fontSize: '12px',
                            fontWeight: 600,
                            color: '#1e293b',
                            background: '#f1f5f9',
                            padding: '3px 8px',
                            borderRadius: '5px',
                          }}
                        >
                          {item.module || '通用技术要求'}
                        </span>
                      </td>
                      <td style={{ padding: '11px 12px', color: '#0f172a', lineHeight: 1.65 }}>
                        <div>{item.requirement}</div>
                        {item.source_quote && item.source_quote.trim() && item.source_quote.trim() !== item.requirement.trim() && (
                          <div
                            style={{
                              marginTop: '6px',
                              padding: '5px 9px',
                              borderLeft: '3px solid #cbd5e1',
                              background: 'rgba(241, 245, 249, 0.7)',
                              fontSize: '12px',
                              color: '#475569',
                              borderRadius: '0 4px 4px 0',
                            }}
                          >
                            原文摘录：{item.source_quote}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '11px 12px' }}>
                        {item.evidence_required && item.evidence_required.trim() ? (
                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'flex-start',
                              gap: '6px',
                              padding: '6px 9px',
                              borderRadius: '6px',
                              background: '#eef2ff',
                              border: '1px solid #c7d2fe',
                              color: '#3730a3',
                              fontSize: '12px',
                              lineHeight: 1.5,
                            }}
                          >
                            <FileCheck size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                            <span>{item.evidence_required}</span>
                          </div>
                        ) : (
                          <span style={{ fontSize: '12px', color: '#94a3b8' }}>无特殊证明要求</span>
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
          '#be123c',
          <ShieldAlert size={16} color="#be123c" />,
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '165px' }}>
                    类别 / 红线标识
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                    资格门槛与红线要求
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '215px' }}>
                    须提供证书 / 业绩 / 佐证
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '160px' }}>
                    不满足后果
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.qualification_redlines.map((item, idx) => (
                  <tr
                    key={item.id || idx}
                    style={{
                      background: item.is_disqualification ? '#fff5f7' : idx % 2 === 1 ? '#fafbfc' : 'white',
                      borderBottom: '1px solid #f1f5f9',
                      verticalAlign: 'top',
                    }}
                  >
                    <td style={{ padding: '11px 12px' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', alignItems: 'flex-start' }}>
                        <span
                          style={{
                            fontSize: '12px',
                            fontWeight: 600,
                            padding: '2px 8px',
                            borderRadius: '5px',
                            background: '#f1f5f9',
                            color: '#1e293b',
                          }}
                        >
                          {item.category || '资格要求'}
                        </span>
                        {item.is_disqualification && (
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '2px 7px',
                              borderRadius: '4px',
                              background: '#ffe4e6',
                              color: '#be123c',
                              border: '1px solid #fda4af',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                            }}
                          >
                            <AlertCircle size={11} /> 废标红线
                          </span>
                        )}
                        {item.clause_no && (
                          <span style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
                            {item.clause_no}
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: '11px 12px', color: '#0f172a', lineHeight: 1.65 }}>
                      {item.requirement}
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      {item.evidence_required && item.evidence_required.trim() ? (
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'flex-start',
                            gap: '6px',
                            padding: '6px 9px',
                            borderRadius: '6px',
                            background: '#fffbeb',
                            border: '1px solid #fde68a',
                            color: '#92400e',
                            fontSize: '12px',
                            lineHeight: 1.5,
                          }}
                        >
                          <FileCheck size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>{item.evidence_required}</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: '#94a3b8' }}>-</span>
                      )}
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      <span
                        style={{
                          fontSize: '12px',
                          fontWeight: item.is_disqualification ? 600 : 500,
                          color: item.is_disqualification ? '#be123c' : '#475569',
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
          '#059669',
          <Award size={16} color="#059669" />,
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '120px' }}>
                    类别 / 条款
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '165px' }}>
                    评分项名称
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '80px', textAlign: 'center' }}>
                    分值
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                    拿满分具体评判标准
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '240px' }}>
                    得分抓手 / 佐证与建议章节
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.scoring_points.map((item, idx) => {
                  const catColor = getScoreCategoryColor(item.category, idx);
                  return (
                    <tr
                      key={item.id || idx}
                      style={{
                        background: idx % 2 === 1 ? '#fafbfc' : 'white',
                        borderBottom: '1px solid #f1f5f9',
                        verticalAlign: 'top',
                      }}
                    >
                      <td style={{ padding: '11px 12px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                          <span
                            style={{
                              fontSize: '11px',
                              fontWeight: 600,
                              padding: '2px 8px',
                              borderRadius: '4px',
                              background: `${catColor}15`,
                              color: catColor,
                            }}
                          >
                            {item.category || '评分项'}
                          </span>
                          {item.clause_no && (
                            <span style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
                              {item.clause_no}
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '11px 12px', fontWeight: 600, color: '#0f172a' }}>
                        {item.item}
                      </td>
                      <td style={{ padding: '11px 12px', textAlign: 'center' }}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 9px',
                            borderRadius: '999px',
                            background: '#ecfdf5',
                            border: '1px solid #a7f3d0',
                            color: '#047857',
                            fontWeight: 700,
                            fontSize: '12px',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {formatScore(Number(item.score) || 0)} 分
                        </span>
                      </td>
                      <td style={{ padding: '11px 12px', color: '#1e293b', lineHeight: 1.65 }}>
                        {item.full_score_criteria || '-'}
                      </td>
                      <td style={{ padding: '11px 12px' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                          {item.evidence_or_focus && item.evidence_or_focus.trim() && (
                            <div
                              style={{
                                padding: '5px 8px',
                                borderRadius: '6px',
                                background: '#f0fdf4',
                                border: '1px solid #bbf7d0',
                                color: '#166534',
                                fontSize: '12px',
                                lineHeight: 1.5,
                              }}
                            >
                              {item.evidence_or_focus}
                            </div>
                          )}
                          {item.suggested_section && item.suggested_section.trim() && (
                            <div
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '4px',
                                fontSize: '11px',
                                color: '#1d4ed8',
                                background: '#eff6ff',
                                padding: '2px 7px',
                                borderRadius: '4px',
                                alignSelf: 'flex-start',
                              }}
                            >
                              <BookOpen size={11} /> 建议章节：{item.suggested_section}
                            </div>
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
                  style={{
                    fontSize: '11px',
                    fontWeight: 600,
                    padding: '2px 8px',
                    borderRadius: '999px',
                    background: 'white',
                    border: `1px solid ${getScoreCategoryColor(cat, idx)}40`,
                    color: getScoreCategoryColor(cat, idx),
                  }}
                >
                  {cat}: {formatScore(total)}分
                </span>
              ))}
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: '#059669',
                  color: 'white',
                }}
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
          '#d97706',
          <Briefcase size={16} color="#d97706" />,
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '110px' }}>
                    条款号
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '185px' }}>
                    商务 / 合同指标
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '220px' }}>
                    核心数值 / 结论
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                    具体规则说明
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.commercial_contract.map((item, idx) => (
                  <tr
                    key={item.id || idx}
                    style={{
                      background: item.is_redline ? '#fff7f7' : idx % 2 === 1 ? '#fafbfc' : 'white',
                      borderBottom: '1px solid #f1f5f9',
                      verticalAlign: 'top',
                    }}
                  >
                    <td style={{ padding: '11px 12px', fontSize: '12px', color: '#64748b', fontFamily: 'monospace' }}>
                      {item.clause_no || '-'}
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, color: '#0f172a' }}>{item.topic}</span>
                        {item.is_redline && (
                          <span
                            style={{
                              fontSize: '10px',
                              fontWeight: 700,
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: '#fee2e2',
                              color: '#dc2626',
                              border: '1px solid #fca5a5',
                            }}
                          >
                            红线硬指标
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      <span
                        style={{
                          fontWeight: 700,
                          color: item.is_redline ? '#b91c1c' : '#1d4ed8',
                          background: item.is_redline ? '#fee2e2' : '#eff6ff',
                          padding: '3px 8px',
                          borderRadius: '5px',
                          display: 'inline-block',
                          lineHeight: 1.5,
                        }}
                      >
                        {item.value || '-'}
                      </span>
                    </td>
                    <td style={{ padding: '11px 12px', color: '#334155', lineHeight: 1.65 }}>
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
          '#0284c7',
          <Send size={16} color="#0284c7" />,
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '110px' }}>
                    条款号
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '175px' }}>
                    硬性事项
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                    具体操作要求
                  </th>
                  <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '220px' }}>
                    时间节点 / 地点
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredKeyPoints.submission_format.map((item, idx) => (
                  <tr
                    key={item.id || idx}
                    style={{
                      background: idx % 2 === 1 ? '#fafbfc' : 'white',
                      borderBottom: '1px solid #f1f5f9',
                      verticalAlign: 'top',
                    }}
                  >
                    <td style={{ padding: '11px 12px', fontSize: '12px', color: '#64748b', fontFamily: 'monospace' }}>
                      {item.clause_no || '-'}
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      <span
                        style={{
                          fontWeight: 600,
                          color: '#0369a1',
                          background: '#e0f2fe',
                          padding: '3px 8px',
                          borderRadius: '5px',
                          fontSize: '12px',
                          display: 'inline-block',
                        }}
                      >
                        {item.topic}
                      </span>
                    </td>
                    <td style={{ padding: '11px 12px', color: '#0f172a', lineHeight: 1.65 }}>
                      {item.requirement}
                    </td>
                    <td style={{ padding: '11px 12px' }}>
                      {item.deadline_or_location && item.deadline_or_location.trim() ? (
                        <div
                          style={{
                            display: 'inline-flex',
                            alignItems: 'flex-start',
                            gap: '5px',
                            padding: '5px 8px',
                            borderRadius: '6px',
                            background: '#f0f9ff',
                            border: '1px solid #bae6fd',
                            color: '#0369a1',
                            fontSize: '12px',
                            lineHeight: 1.5,
                          }}
                        >
                          <Clock size={13} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>{item.deadline_or_location}</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: '12px', color: '#94a3b8' }}>-</span>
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
          '#ea580c',
          <Flag size={16} color="#ea580c" />,
          <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {filteredKeyPoints.risk_clarification.map((item, idx) => {
              const sev = SEVERITY_META[item.severity] || SEVERITY_META.medium;
              return (
                <div
                  key={item.id || idx}
                  style={{
                    borderRadius: '8px',
                    border: `1px solid ${sev.border}`,
                    borderLeft: `4px solid ${sev.color}`,
                    background: 'white',
                    padding: '12px 14px',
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
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '4px',
                        background: sev.badgeBg,
                        color: sev.color,
                      }}
                    >
                      {sev.label}
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        color: '#0f172a',
                        background: '#f1f5f9',
                        padding: '2px 8px',
                        borderRadius: '4px',
                      }}
                    >
                      {item.category || '风险条款'}
                    </span>
                    {item.clause_no && (
                      <span style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
                        条款：{item.clause_no}
                      </span>
                    )}
                    {item.id && (
                      <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: 'auto' }}>
                        {item.id}
                      </span>
                    )}
                  </div>

                  {item.clause_content && (
                    <div
                      style={{
                        padding: '7px 10px',
                        background: '#f8fafc',
                        borderLeft: '3px solid #cbd5e1',
                        borderRadius: '0 6px 6px 0',
                        fontSize: '12px',
                        color: '#334155',
                        marginBottom: '8px',
                        lineHeight: 1.6,
                      }}
                    >
                      <strong style={{ color: '#475569' }}>问题条款原文：</strong>
                      {item.clause_content}
                    </div>
                  )}

                  {item.analysis && (
                    <div style={{ fontSize: '13px', color: '#1e293b', lineHeight: 1.65, marginBottom: '8px' }}>
                      <strong style={{ color: '#475569' }}>倾向性与风险分析：</strong>
                      {item.analysis}
                    </div>
                  )}

                  {item.action_suggestion && (
                    <div
                      style={{
                        padding: '7px 10px',
                        background: '#ecfdf5',
                        border: '1px solid #a7f3d0',
                        borderRadius: '6px',
                        fontSize: '12px',
                        color: '#065f46',
                        lineHeight: 1.6,
                      }}
                    >
                      <strong>建议澄清 / 应对动作：</strong>
                      {item.action_suggestion}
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
        {/* 下游衔接说明横幅 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '10px',
            padding: '12px 16px',
            borderRadius: '10px',
            background: 'linear-gradient(135deg, #fffbeb 0%, #eff6ff 100%)',
            border: '1px solid #fde68a',
            marginBottom: '16px',
            fontSize: '13px',
            color: '#78350f',
            lineHeight: 1.65,
          }}
        >
          <ShieldAlert size={18} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
          <div>
            集中汇总本招标文件中所有不可偏离的 ★/▲ 技术参数、废标红线条款、硬性资格门槛与商务合同限额。进入下一步『投标生成』撰写各章正文时，系统会自动匹配并推送本章关联的实质性要求，辅助逐条正面响应。
          </div>
        </div>

        {/* 顶部操作栏 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '16px',
            padding: '12px 16px',
            background: '#f8fafc',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Shield size={17} color="#d97706" />
              <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>实质性要求与红线总览</span>
            </div>
            {view && (
              <>
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '2px 10px',
                    borderRadius: '999px',
                    background: isDeepScanned ? '#ecfdf5' : '#eff6ff',
                    color: isDeepScanned ? '#047857' : '#1d4ed8',
                    border: `1px solid ${isDeepScanned ? '#a7f3d0' : '#bfdbfe'}`,
                  }}
                >
                  {isDeepScanned ? '已完成全书 ★/▲ 深度扫描核验（已持久化）' : '已从重点提炼自动汇总'}
                </span>
                <span style={{ fontSize: '12px', color: '#64748b' }}>
                  共 {view.totalCount} 项实质性条目
                  {!isDeepScanned ? '（建议运行全书深度扫描核验，防遗漏行级 ★/▲ 参数）' : ''}
                </span>
              </>
            )}
          </div>

          <button
            onClick={handleExtractMandatory}
            disabled={mandatoryLoading || loading}
            style={{
              padding: '8px 16px',
              background: '#d97706',
              color: 'white',
              border: 'none',
              borderRadius: '7px',
              cursor: mandatoryLoading || loading ? 'not-allowed' : 'pointer',
              fontSize: '12px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              boxShadow: '0 2px 6px rgba(217, 119, 6, 0.25)',
              opacity: mandatoryLoading || loading ? 0.7 : 1,
            }}
          >
            {mandatoryLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Shield size={14} />
            )}
            {mandatoryLoading ? '正在全书扫描核验...' : '全书 ★/▲ 深度扫描核验'}
          </button>
        </div>

        {!view ? (
          <div
            style={{
              padding: '44px 24px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed var(--color-border)',
            }}
          >
            <Shield size={34} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              暂未提取到实质性要求与红线数据
            </div>
            <p
              style={{
                fontSize: '13px',
                color: '#64748b',
                maxWidth: '520px',
                margin: '0 auto 16px',
                lineHeight: 1.65,
              }}
            >
              点击下方按钮即可执行全书确定性 ★/▲ 行级扫描 + AI 深度提取，完整识别强制技术参数、废标红线、硬性资格门槛与商务合同限额。
            </p>
            <button
              onClick={handleExtractMandatory}
              disabled={mandatoryLoading || loading}
              style={{
                padding: '9px 22px',
                background: '#d97706',
                color: 'white',
                border: 'none',
                borderRadius: '7px',
                cursor: mandatoryLoading || loading ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                opacity: mandatoryLoading || loading ? 0.7 : 1,
              }}
            >
              {mandatoryLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={14} />
              )}
              {mandatoryLoading ? '正在全书扫描核验...' : '全书 ★/▲ 深度扫描核验'}
            </button>
          </div>
        ) : (
          <>
            {/* 4 张核心汇总统计卡片 */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: '12px',
                marginBottom: '16px',
              }}
            >
              {/* 1. ★/▲ 强制与重要参数 */}
              <div
                onClick={() =>
                  setMandatorySectionFilter((prev) => (prev === 'params' ? 'all' : 'params'))
                }
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: '#fffbeb',
                  border:
                    mandatorySectionFilter === 'params' ? '2px solid #d97706' : '1px solid #fde68a',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#92400e' }}>
                    ★/▲ 强制与重要参数
                  </span>
                  <Star size={15} color="#d97706" />
                </div>
                <div style={{ fontSize: '24px', fontWeight: 800, color: '#b45309', lineHeight: 1.2 }}>
                  {view.mandatory_params.length}
                </div>
                <div
                  style={{
                    fontSize: '11px',
                    color: '#78350f',
                    marginTop: '6px',
                    display: 'flex',
                    gap: '10px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ color: '#dc2626', fontWeight: 700 }}>★ 强制 {view.starCount}</span>
                  <span style={{ color: '#d97706', fontWeight: 700 }}>▲ 重要 {view.triangleCount}</span>
                  {view.otherParamCount > 0 && (
                    <span style={{ color: '#64748b' }}>其他 {view.otherParamCount}</span>
                  )}
                </div>
              </div>

              {/* 2. 废标红线条款 */}
              <div
                onClick={() =>
                  setMandatorySectionFilter((prev) =>
                    prev === 'disqualification' ? 'all' : 'disqualification',
                  )
                }
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: '#fef2f2',
                  border:
                    mandatorySectionFilter === 'disqualification'
                      ? '2px solid #dc2626'
                      : '1px solid #fecaca',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#991b1b' }}>废标红线条款</span>
                  <ShieldAlert size={15} color="#dc2626" />
                </div>
                <div style={{ fontSize: '24px', fontWeight: 800, color: '#dc2626', lineHeight: 1.2 }}>
                  {view.disqualification_clauses.length}
                </div>
                <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '6px' }}>
                  {view.disqualification_clauses.length > 0
                    ? '不满足将直接废标，须逐条回应'
                    : '未识别到显式废标条款'}
                </div>
              </div>

              {/* 3. 硬性资格门槛 */}
              <div
                onClick={() =>
                  setMandatorySectionFilter((prev) =>
                    prev === 'qualifications' ? 'all' : 'qualifications',
                  )
                }
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: '#eff6ff',
                  border:
                    mandatorySectionFilter === 'qualifications'
                      ? '2px solid #2563eb'
                      : '1px solid #bfdbfe',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#1e40af' }}>硬性资格门槛</span>
                  <FileCheck size={15} color="#2563eb" />
                </div>
                <div style={{ fontSize: '24px', fontWeight: 800, color: '#1d4ed8', lineHeight: 1.2 }}>
                  {view.hard_qualifications.length}
                </div>
                <div style={{ fontSize: '11px', color: '#3b82f6', marginTop: '6px' }}>
                  资质 / 业绩 / 人员 / 财务门槛
                </div>
              </div>

              {/* 4. 评分权重分布 */}
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: '#f8fafc',
                  border: '1px solid var(--color-border)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#334155' }}>评分权重分布</span>
                  <BarChart3 size={15} color="#059669" />
                </div>
                {view.scoring_weights.length > 0 ? (
                  <>
                    <div
                      style={{
                        display: 'flex',
                        height: '7px',
                        borderRadius: '999px',
                        overflow: 'hidden',
                        background: '#e2e8f0',
                        marginBottom: '8px',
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
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '2px 7px',
                            borderRadius: '6px',
                            background: 'white',
                            border: `1px solid ${w.color}33`,
                            color: w.color,
                          }}
                        >
                          {w.label} {w.value}
                        </span>
                      ))}
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '4px' }}>
                    暂未提取到商务/技术/价格权重占比
                  </div>
                )}
              </div>
            </div>

            {/* 搜索与快捷筛选工具条 */}
            <div
              style={{
                background: '#f8fafc',
                border: '1px solid var(--color-border)',
                borderRadius: '10px',
                padding: '12px 16px',
                marginBottom: '18px',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  flexWrap: 'wrap',
                  marginBottom: '10px',
                }}
              >
                <div style={{ position: 'relative', flex: '1 1 280px', minWidth: '220px' }}>
                  <Search
                    size={15}
                    color="#94a3b8"
                    style={{ position: 'absolute', left: '11px', top: '50%', transform: 'translateY(-50%)' }}
                  />
                  <input
                    type="text"
                    value={mandatorySearch}
                    onChange={(e) => setMandatorySearch(e.target.value)}
                    placeholder="按编号、条款号、模块分类、★/▲ 参数要求、废标条款、资格门槛或商务限额实时搜索..."
                    style={{
                      width: '100%',
                      padding: '8px 32px 8px 34px',
                      borderRadius: '7px',
                      border: '1px solid #cbd5e1',
                      background: 'white',
                      fontSize: '13px',
                      color: '#0f172a',
                      outline: 'none',
                    }}
                  />
                  {mandatorySearch && (
                    <button
                      onClick={() => setMandatorySearch('')}
                      title="清空搜索"
                      style={{
                        position: 'absolute',
                        right: '8px',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        color: '#94a3b8',
                        display: 'flex',
                        alignItems: 'center',
                      }}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {/* 板块筛选 */}
                <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {(
                    [
                      { key: 'all', label: `全部模块 (${view.totalCount})`, color: '#1d4ed8', bg: '#dbeafe' },
                      {
                        key: 'params',
                        label: `★/▲ 参数 (${view.mandatory_params.length})`,
                        color: '#b45309',
                        bg: '#fef3c7',
                      },
                      {
                        key: 'disqualification',
                        label: `废标红线 (${view.disqualification_clauses.length})`,
                        color: '#dc2626',
                        bg: '#fee2e2',
                      },
                      {
                        key: 'qualifications',
                        label: `硬性资格 (${view.hard_qualifications.length})`,
                        color: '#1d4ed8',
                        bg: '#dbeafe',
                      },
                      {
                        key: 'commercial',
                        label: `商务红线 (${view.commercial_redlines.length})`,
                        color: '#c2410c',
                        bg: '#ffedd5',
                      },
                    ] as Array<{ key: MandatorySectionFilter; label: string; color: string; bg: string }>
                  ).map((opt) => {
                    const active = mandatorySectionFilter === opt.key;
                    return (
                      <button
                        key={opt.key}
                        onClick={() => setMandatorySectionFilter(opt.key)}
                        style={{
                          padding: '5px 11px',
                          borderRadius: '999px',
                          fontSize: '12px',
                          fontWeight: active ? 600 : 500,
                          cursor: 'pointer',
                          border: `1px solid ${active ? opt.color : '#cbd5e1'}`,
                          background: active ? opt.bg : 'white',
                          color: active ? opt.color : '#475569',
                        }}
                      >
                        {opt.label}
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
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                    flexWrap: 'wrap',
                    paddingTop: '10px',
                    borderTop: '1px dashed #e2e8f0',
                  }}
                >
                  {(mandatorySectionFilter === 'all' || mandatorySectionFilter === 'params') &&
                  view.mandatory_params.length > 0 ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '12px', color: '#64748b' }}>参数级别筛选：</span>
                      {(
                        [
                          { key: 'all', label: `全部参数 (${view.mandatory_params.length})`, color: '#334155', bg: '#e2e8f0' },
                          { key: 'star', label: `★ 强制参数 (${view.starCount})`, color: '#dc2626', bg: '#fee2e2' },
                          { key: 'triangle', label: `▲ 重要参数 (${view.triangleCount})`, color: '#b45309', bg: '#fef3c7' },
                          ...(view.otherParamCount > 0
                            ? [
                                {
                                  key: 'other' as MandatoryMarkerFilter,
                                  label: `其他实质性 (${view.otherParamCount})`,
                                  color: '#475569',
                                  bg: '#f1f5f9',
                                },
                              ]
                            : []),
                        ] as Array<{ key: MandatoryMarkerFilter; label: string; color: string; bg: string }>
                      ).map((opt) => {
                        const active = mandatoryMarkerFilter === opt.key;
                        return (
                          <button
                            key={opt.key}
                            onClick={() => setMandatoryMarkerFilter(opt.key)}
                            style={{
                              padding: '3px 10px',
                              borderRadius: '6px',
                              fontSize: '12px',
                              fontWeight: active ? 600 : 500,
                              cursor: 'pointer',
                              border: `1px solid ${active ? opt.color : '#e2e8f0'}`,
                              background: active ? opt.bg : 'white',
                              color: active ? opt.color : '#475569',
                            }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span style={{ fontSize: '12px', color: '#64748b' }}>已启用板块 / 关键词过滤</span>
                  )}

                  {isFiltered && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto' }}>
                      <span style={{ fontSize: '12px', color: '#475569' }}>
                        当前命中 <strong>{filteredMandatory.totalMatches}</strong> 项
                      </span>
                      <button
                        onClick={() => {
                          setMandatorySearch('');
                          setMandatoryMarkerFilter('all');
                          setMandatorySectionFilter('all');
                        }}
                        style={{
                          padding: '3px 9px',
                          fontSize: '12px',
                          background: 'white',
                          border: '1px solid #cbd5e1',
                          borderRadius: '5px',
                          cursor: 'pointer',
                          color: '#475569',
                        }}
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
                style={{
                  padding: '36px 20px',
                  textAlign: 'center',
                  background: '#f8fafc',
                  borderRadius: '10px',
                  border: '1px dashed #cbd5e1',
                  marginBottom: '16px',
                }}
              >
                <Search size={28} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
                <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
                  未匹配到符合条件的实质性要求条目
                </div>
                <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '14px' }}>
                  当前搜索关键词或筛选条件下无结果，可重置筛选查看全部 {view.totalCount} 项实质性要求。
                </p>
                <button
                  onClick={() => {
                    setMandatorySearch('');
                    setMandatoryMarkerFilter('all');
                    setMandatorySectionFilter('all');
                  }}
                  style={{
                    padding: '6px 16px',
                    background: 'white',
                    border: '1px solid var(--color-primary)',
                    color: 'var(--color-primary)',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '12px',
                    fontWeight: 500,
                  }}
                >
                  重置筛选条件
                </button>
              </div>
            )}

            {/* 板块 1: ★/▲ 强制与重要参数表 */}
            {showParamsSection && (
              <div
                style={{
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: 'white',
                  overflow: 'hidden',
                  marginBottom: '18px',
                }}
              >
                <div
                  style={{
                    padding: '12px 16px',
                    background: '#fef2f2',
                    borderBottom: '1px solid #fecaca',
                    borderLeft: '4px solid #dc2626',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Star size={16} color="#dc2626" />
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      1. ★/▲ 强制与重要参数表
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#fee2e2',
                        color: '#dc2626',
                      }}
                    >
                      {filteredMandatory.mandatory_params.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: '#7f1d1d' }}>
                    ★ 不可偏离（负偏离即废标） · ▲ 重要指标（偏离将重点扣分）
                  </span>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                        <th style={{ padding: '10px 12px', width: '92px', color: '#475569', fontWeight: 600 }}>编号</th>
                        <th style={{ padding: '10px 12px', width: '102px', color: '#475569', fontWeight: 600 }}>级别标记</th>
                        <th style={{ padding: '10px 12px', width: '130px', color: '#475569', fontWeight: 600 }}>模块分类</th>
                        <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>具体参数要求</th>
                        <th style={{ padding: '10px 12px', width: '220px', color: '#475569', fontWeight: 600 }}>
                          条款来源与所需佐证
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMandatory.mandatory_params.map((item, idx) => (
                        <tr
                          key={`${item.id}-${idx}`}
                          style={{
                            borderBottom: '1px solid #f1f5f9',
                            background:
                              item.kind === 'star'
                                ? '#fffafa'
                                : item.kind === 'triangle'
                                  ? '#fffdf5'
                                  : idx % 2 === 1
                                    ? '#fafbfc'
                                    : 'white',
                            verticalAlign: 'top',
                          }}
                        >
                          <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontSize: '12px', color: '#475569' }}>
                            {item.id}
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            {item.kind === 'star' ? (
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background: '#fef2f2',
                                  color: '#dc2626',
                                  border: '1px solid #fecaca',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                ★ 强制
                              </span>
                            ) : item.kind === 'triangle' ? (
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background: '#fffbeb',
                                  color: '#d97706',
                                  border: '1px solid #fde68a',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                ▲ 重要
                              </span>
                            ) : (
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 500,
                                  background: '#f1f5f9',
                                  color: '#475569',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {item.marker || '实质性'}
                              </span>
                            )}
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '2px 8px',
                                borderRadius: '5px',
                                fontSize: '12px',
                                fontWeight: 500,
                                background: '#eff6ff',
                                color: '#1d4ed8',
                              }}
                            >
                              {item.module}
                            </span>
                          </td>
                          <td style={{ padding: '10px 12px', color: '#0f172a', lineHeight: 1.65 }}>
                            <div>{item.content}</div>
                            {item.source_quote && item.source_quote.trim() !== item.content.trim() && (
                              <div
                                style={{
                                  marginTop: '6px',
                                  padding: '5px 9px',
                                  borderLeft: '3px solid #cbd5e1',
                                  background: '#f8fafc',
                                  fontSize: '12px',
                                  color: '#475569',
                                  borderRadius: '0 4px 4px 0',
                                }}
                              >
                                原文摘录：{item.source_quote}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                              {item.clause_no ? (
                                <span
                                  style={{
                                    fontSize: '11px',
                                    fontFamily: 'monospace',
                                    padding: '2px 7px',
                                    borderRadius: '4px',
                                    background: '#f1f5f9',
                                    color: '#334155',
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
                                    gap: '5px',
                                    padding: '5px 8px',
                                    borderRadius: '6px',
                                    background: '#fffbeb',
                                    border: '1px solid #fde68a',
                                    color: '#92400e',
                                    fontSize: '12px',
                                    lineHeight: 1.5,
                                  }}
                                >
                                  <FileCheck size={13} style={{ flexShrink: 0, marginTop: '2px' }} />
                                  <span>{item.evidence_required}</span>
                                </div>
                              ) : !item.clause_no ? (
                                <span style={{ fontSize: '12px', color: '#94a3b8' }}>-</span>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 板块 2: 废标红线条款清单 */}
            {showDisqSection && (
              <div
                style={{
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: 'white',
                  overflow: 'hidden',
                  marginBottom: '18px',
                }}
              >
                <div
                  style={{
                    padding: '12px 16px',
                    background: '#fff1f2',
                    borderBottom: '1px solid #fecdd3',
                    borderLeft: '4px solid #be123c',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <ShieldAlert size={16} color="#be123c" />
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      2. 废标红线条款清单
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#ffe4e6',
                        color: '#be123c',
                      }}
                    >
                      {filteredMandatory.disqualification_clauses.length} 条
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: '#9f1239' }}>
                    任何一条未满足或未按要求提供佐证，均可能触发否决投标
                  </span>
                </div>

                <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {filteredMandatory.disqualification_clauses.map((item, idx) => (
                    <div
                      key={`${item.id}-${idx}`}
                      style={{
                        padding: '12px 14px',
                        borderRadius: '8px',
                        border: `1px solid ${item.isCritical ? '#fecaca' : '#fde68a'}`,
                        borderLeft: `4px solid ${item.isCritical ? '#dc2626' : '#d97706'}`,
                        background: item.isCritical ? '#fef2f2' : '#fffbeb',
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
                        <span style={{ fontFamily: 'monospace', fontSize: '11px', color: '#64748b', fontWeight: 600 }}>
                          {item.id}
                        </span>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: item.isCritical ? '#dc2626' : '#d97706',
                            color: 'white',
                          }}
                        >
                          {item.isCritical ? '致命废标' : '警告风险'}
                        </span>
                        {item.clause_no && (
                          <span
                            style={{
                              fontSize: '11px',
                              fontFamily: 'monospace',
                              color: '#475569',
                              background: 'white',
                              padding: '1px 7px',
                              borderRadius: '4px',
                              border: '1px solid #e2e8f0',
                            }}
                          >
                            条款：{item.clause_no}
                          </span>
                        )}
                      </div>
                      <div style={{ color: '#0f172a', lineHeight: 1.65 }}>{item.content}</div>
                      {item.consequence && (
                        <div
                          style={{
                            marginTop: '6px',
                            fontSize: '12px',
                            color: '#b91c1c',
                            fontWeight: 600,
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                          }}
                        >
                          <AlertCircle size={13} />
                          <span>不满足后果：{item.consequence}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 板块 3: 硬性资格要求卡片网格 */}
            {showQualsSection && (
              <div
                style={{
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: 'white',
                  overflow: 'hidden',
                  marginBottom: '18px',
                }}
              >
                <div
                  style={{
                    padding: '12px 16px',
                    background: '#eff6ff',
                    borderBottom: '1px solid #bfdbfe',
                    borderLeft: '4px solid #2563eb',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <FileCheck size={16} color="#2563eb" />
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      3. 硬性资格要求清单
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#dbeafe',
                        color: '#1d4ed8',
                      }}
                    >
                      {filteredMandatory.hard_qualifications.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: '#1e40af' }}>
                    资格预审 / 符合性审查所需的资质、业绩、人员与财务证明材料
                  </span>
                </div>

                <div
                  style={{
                    padding: '14px',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
                    gap: '12px',
                  }}
                >
                  {filteredMandatory.hard_qualifications.map((item, idx) => (
                    <div
                      key={`${item.id}-${idx}`}
                      style={{
                        padding: '12px 14px',
                        borderRadius: '8px',
                        border: `1px solid ${item.is_disqualification ? '#fecaca' : '#dbeafe'}`,
                        background: item.is_disqualification ? '#fffafa' : '#f8fafc',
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
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: '4px',
                              background: '#dbeafe',
                              color: '#1d4ed8',
                              fontSize: '11px',
                              fontWeight: 600,
                            }}
                          >
                            {item.type}
                          </span>
                          {item.is_disqualification && (
                            <span
                              style={{
                                padding: '2px 6px',
                                borderRadius: '4px',
                                background: '#fee2e2',
                                color: '#dc2626',
                                fontSize: '10px',
                                fontWeight: 700,
                              }}
                            >
                              废标红线
                            </span>
                          )}
                        </div>
                        <span style={{ fontFamily: 'monospace', fontSize: '11px', color: '#64748b' }}>
                          {item.clause_no ? `${item.id} · ${item.clause_no}` : item.id}
                        </span>
                      </div>
                      <div style={{ color: '#0f172a', lineHeight: 1.65 }}>{item.content}</div>
                      {item.evidence_required && (
                        <div
                          style={{
                            marginTop: 'auto',
                            padding: '6px 9px',
                            borderRadius: '6px',
                            background: '#eff6ff',
                            border: '1px solid #bfdbfe',
                            fontSize: '12px',
                            color: '#1e40af',
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: '5px',
                            lineHeight: 1.5,
                          }}
                        >
                          <FileCheck size={13} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>佐证材料：{item.evidence_required}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 板块 4: 商务与合同硬红线表格 */}
            {showCommSection && (
              <div
                style={{
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  background: 'white',
                  overflow: 'hidden',
                  marginBottom: '18px',
                }}
              >
                <div
                  style={{
                    padding: '12px 16px',
                    background: '#fffbeb',
                    borderBottom: '1px solid #fde68a',
                    borderLeft: '4px solid #d97706',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Briefcase size={16} color="#d97706" />
                    <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                      4. 商务与合同硬红线
                    </span>
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 600,
                        padding: '1px 8px',
                        borderRadius: '999px',
                        background: '#fef3c7',
                        color: '#b45309',
                      }}
                    >
                      {filteredMandatory.commercial_redlines.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: '#92400e' }}>
                    最高限价、投标保证金、工期/交货期、质保期、付款方式等商务底线
                  </span>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                    <thead>
                      <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                        <th style={{ padding: '10px 12px', width: '110px', color: '#475569', fontWeight: 600 }}>
                          编号 / 条款
                        </th>
                        <th style={{ padding: '10px 12px', width: '175px', color: '#475569', fontWeight: 600 }}>
                          商务主题
                        </th>
                        <th style={{ padding: '10px 12px', width: '220px', color: '#475569', fontWeight: 600 }}>
                          核心指标 / 限额
                        </th>
                        <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                          具体规则说明
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredMandatory.commercial_redlines.map((item, idx) => (
                        <tr
                          key={`${item.id}-${idx}`}
                          style={{
                            borderBottom: '1px solid #f1f5f9',
                            background: item.is_redline ? '#fffdf5' : idx % 2 === 1 ? '#fafbfc' : 'white',
                            verticalAlign: 'top',
                          }}
                        >
                          <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontSize: '12px', color: '#64748b' }}>
                            <div>{item.id}</div>
                            {item.clause_no && (
                              <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>
                                {item.clause_no}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 600, color: item.is_redline ? '#92400e' : '#0f172a' }}>
                                {item.topic}
                              </span>
                              {item.is_redline && (
                                <span
                                  style={{
                                    fontSize: '10px',
                                    fontWeight: 700,
                                    padding: '1px 6px',
                                    borderRadius: '4px',
                                    background: '#fee2e2',
                                    color: '#dc2626',
                                    border: '1px solid #fca5a5',
                                  }}
                                >
                                  红线
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: '10px 12px' }}>
                            <span
                              style={{
                                display: 'inline-block',
                                fontWeight: 700,
                                color: item.is_redline ? '#b91c1c' : '#1d4ed8',
                                background: item.is_redline ? '#fee2e2' : '#eff6ff',
                                padding: '3px 8px',
                                borderRadius: '5px',
                                lineHeight: 1.5,
                              }}
                            >
                              {item.value}
                            </span>
                          </td>
                          <td style={{ padding: '10px 12px', color: '#334155', lineHeight: 1.65 }}>
                            {item.detail || '-'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 深度扫描原始 JSON 查看（仅已运行深度扫描时显示） */}
            {view.raw && (
              <details style={{ marginTop: '12px' }}>
                <summary
                  style={{
                    fontSize: '12px',
                    color: 'var(--color-text-secondary)',
                    cursor: 'pointer',
                    userSelect: 'none',
                    padding: '6px 0',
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
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '16px',
            padding: '12px 16px',
            background: '#f8fafc',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <BarChart3 size={17} color="#059669" />
              <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>结构化评分矩阵</span>
            </div>
            {matrix && (
              <>
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '2px 10px',
                    borderRadius: '999px',
                    background: '#ecfdf5',
                    color: '#047857',
                    border: '1px solid #a7f3d0',
                  }}
                >
                  总分 {formatScore(matrix.total_score)} 分 · 共 {matrix.rows.length} 项
                </span>
                <span style={{ fontSize: '12px', color: '#64748b' }}>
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
            onClick={handleBuildScoringMatrix}
            disabled={matrixLoading || loading}
            style={{
              padding: '7px 14px',
              background: 'var(--color-primary)',
              color: 'white',
              border: 'none',
              borderRadius: '7px',
              cursor: matrixLoading || loading ? 'not-allowed' : 'pointer',
              fontSize: '12px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              opacity: matrixLoading || loading ? 0.7 : 1,
            }}
          >
            {matrixLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <RefreshCw size={14} />
            )}
            {matrixLoading ? '正在重构评分矩阵...' : 'AI 深度重构评分矩阵'}
          </button>
        </div>

        {!matrix ? (
          <div
            style={{
              padding: '44px 24px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed var(--color-border)',
            }}
          >
            <Award size={34} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              暂未生成评分矩阵
            </div>
            <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '16px' }}>
              点击「AI 深度重构评分矩阵」即可从全书评标办法提取完整分值构成与逐项评分标准。
            </p>
            <button
              onClick={handleBuildScoringMatrix}
              disabled={matrixLoading || loading}
              style={{
                padding: '9px 20px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '7px',
                cursor: matrixLoading || loading ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              {matrixLoading ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Sparkles size={14} />}
              立即构建评分矩阵
            </button>
          </div>
        ) : (
          <>
            {/* 分值构成条 */}
            {categoryEntries.length > 0 && (
              <div
                style={{
                  padding: '14px 16px',
                  background: 'white',
                  border: '1px solid var(--color-border)',
                  borderRadius: '10px',
                  marginBottom: '16px',
                }}
              >
                <div style={{ fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '10px' }}>
                  分值构成分布（总计 {formatScore(matrix.total_score)} 分）
                </div>
                <div
                  style={{
                    display: 'flex',
                    height: '14px',
                    borderRadius: '7px',
                    overflow: 'hidden',
                    background: '#e2e8f0',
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
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px 18px' }}>
                  {categoryEntries.map(([cat, score], idx) => {
                    const color = getScoreCategoryColor(cat, idx);
                    const pct = Math.round((Number(score) / totalForBar) * 100);
                    return (
                      <div key={cat} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                        <span
                          style={{
                            width: '10px',
                            height: '10px',
                            borderRadius: '3px',
                            background: color,
                            display: 'inline-block',
                          }}
                        />
                        <span style={{ color: '#334155', fontWeight: 600 }}>{cat}</span>
                        <span style={{ color, fontWeight: 700 }}>{formatScore(Number(score))} 分</span>
                        <span style={{ color: '#94a3b8' }}>({pct}%)</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 评分矩阵完整表格 */}
            <div
              style={{
                borderRadius: '10px',
                border: '1px solid var(--color-border)',
                overflow: 'hidden',
                background: 'white',
              }}
            >
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                  <thead>
                    <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', textAlign: 'left' }}>
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '60px', textAlign: 'center' }}>
                        序号
                      </th>
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '100px' }}>
                        类别
                      </th>
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '180px' }}>
                        评分项
                      </th>
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '84px', textAlign: 'center' }}>
                        分值
                      </th>
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600 }}>
                        评分标准与拿满分要求
                      </th>
                      {hasEvidenceColumn && (
                        <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '200px' }}>
                          得分抓手 / 佐证
                        </th>
                      )}
                      <th style={{ padding: '10px 12px', color: '#475569', fontWeight: 600, width: '160px' }}>
                        建议应答章节
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {matrix.rows.map((row, idx) => {
                      const catColor = getScoreCategoryColor(row.category || '', idx);
                      return (
                        <tr
                          key={idx}
                          style={{
                            background: idx % 2 === 1 ? '#fafbfc' : 'white',
                            borderBottom: '1px solid #f1f5f9',
                            verticalAlign: 'top',
                          }}
                        >
                          <td style={{ padding: '11px 12px', textAlign: 'center', color: '#64748b', fontWeight: 600 }}>
                            {row.seq ?? idx + 1}
                          </td>
                          <td style={{ padding: '11px 12px' }}>
                            <span
                              style={{
                                fontSize: '11px',
                                fontWeight: 600,
                                padding: '2px 8px',
                                borderRadius: '4px',
                                background: `${catColor}15`,
                                color: catColor,
                                display: 'inline-block',
                              }}
                            >
                              {row.category || '未分类'}
                            </span>
                          </td>
                          <td style={{ padding: '11px 12px', fontWeight: 600, color: '#0f172a' }}>
                            <div>{row.item}</div>
                            {row.clause_no && (
                              <div style={{ fontSize: '11px', color: '#94a3b8', fontWeight: 400, marginTop: '3px', fontFamily: 'monospace' }}>
                                {row.clause_no}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '11px 12px', textAlign: 'center' }}>
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '3px 9px',
                                borderRadius: '999px',
                                background: '#ecfdf5',
                                border: '1px solid #a7f3d0',
                                color: '#047857',
                                fontWeight: 700,
                                fontSize: '12px',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {formatScore(Number(row.score) || 0)} 分
                            </span>
                          </td>
                          <td style={{ padding: '11px 12px', color: '#1e293b', lineHeight: 1.65 }}>
                            {row.criteria || '-'}
                          </td>
                          {hasEvidenceColumn && (
                            <td style={{ padding: '11px 12px', fontSize: '12px', color: '#166534', lineHeight: 1.6 }}>
                              {row.evidence_or_focus || <span style={{ color: '#94a3b8' }}>-</span>}
                            </td>
                          )}
                          <td style={{ padding: '11px 12px' }}>
                            {row.response_section ? (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  fontSize: '12px',
                                  color: '#1d4ed8',
                                  background: '#eff6ff',
                                  padding: '3px 8px',
                                  borderRadius: '5px',
                                }}
                              >
                                <BookOpen size={12} /> {row.response_section}
                              </span>
                            ) : (
                              <span style={{ fontSize: '12px', color: '#94a3b8' }}>-</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr style={{ background: '#f8fafc', borderTop: '2px solid #e2e8f0' }}>
                      <td colSpan={3} style={{ padding: '11px 12px', fontWeight: 700, color: '#0f172a' }}>
                        总计（{matrix.rows.length} 个评分项）
                      </td>
                      <td style={{ padding: '11px 12px', textAlign: 'center', fontWeight: 800, color: '#047857', fontSize: '14px' }}>
                        {formatScore(matrix.total_score)} 分
                      </td>
                      <td colSpan={hasEvidenceColumn ? 3 : 2} />
                    </tr>
                  </tfoot>
                </table>
              </div>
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
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '16px',
            padding: '12px 16px',
            background: '#f8fafc',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <ShieldAlert size={17} color="#dc2626" />
            <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>全书风险预警与控标扫描</span>
            {riskData && (
              <>
                <span
                  style={{
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '2px 10px',
                    borderRadius: '999px',
                    background: overallMeta.badgeBg,
                    color: overallMeta.color,
                    border: `1px solid ${overallMeta.border}`,
                  }}
                >
                  综合等级：{overallMeta.label}
                </span>
                <span style={{ fontSize: '12px', color: '#64748b' }}>
                  共识别 {riskData.total_risks ?? allRisks.length} 条风险
                  {isDerivedOnly ? '（来自重点提炼初筛，可运行深度扫描获取法律依据与质疑要点）' : ''}
                </span>
              </>
            )}
          </div>

          <button
            onClick={handleRiskAlert}
            disabled={riskLoading || loading}
            style={{
              padding: '7px 14px',
              background: '#dc2626',
              color: 'white',
              border: 'none',
              borderRadius: '7px',
              cursor: riskLoading || loading ? 'not-allowed' : 'pointer',
              fontSize: '12px',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              opacity: riskLoading || loading ? 0.7 : 1,
            }}
          >
            {riskLoading ? (
              <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Shield size={14} />
            )}
            {riskLoading ? '正在全书深度扫描...' : '全书深度风险扫描'}
          </button>
        </div>

        {!riskData ? (
          <div
            style={{
              padding: '44px 24px',
              textAlign: 'center',
              background: '#f8fafc',
              borderRadius: '10px',
              border: '1px dashed var(--color-border)',
            }}
          >
            <Shield size={34} color="#94a3b8" style={{ margin: '0 auto 10px' }} />
            <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '6px' }}>
              暂未执行全书深度风险扫描
            </div>
            <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '16px' }}>
              系统将扫描排他性品牌参数、倾向性主观评分、苛刻履约/付款条款与法规冲突，输出质疑与应对要点。
            </p>
            <button
              onClick={handleRiskAlert}
              disabled={riskLoading || loading}
              style={{
                padding: '9px 20px',
                background: '#dc2626',
                color: 'white',
                border: 'none',
                borderRadius: '7px',
                cursor: riskLoading || loading ? 'not-allowed' : 'pointer',
                fontSize: '13px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              {riskLoading ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <ShieldAlert size={14} />}
              立即执行全书深度风险扫描
            </button>
          </div>
        ) : (
          <>
            {/* 风险等级分布卡片（支持点击按等级筛选） */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                gap: '10px',
                marginBottom: '16px',
              }}
            >
              {sevCards.map((card) => {
                const meta = SEVERITY_META[card.key];
                const active = severityFilter === card.key;
                return (
                  <button
                    key={card.key}
                    onClick={() => setSeverityFilter((prev) => (prev === card.key ? 'all' : card.key))}
                    style={{
                      textAlign: 'left',
                      padding: '12px 14px',
                      borderRadius: '9px',
                      cursor: 'pointer',
                      background: active ? meta.bg : 'white',
                      border: `1px solid ${active ? meta.color : meta.border}`,
                      boxShadow: active ? `0 0 0 2px ${meta.color}22` : 'none',
                      transition: 'all 0.15s',
                    }}
                  >
                    <div style={{ fontSize: '12px', color: meta.color, fontWeight: 600, marginBottom: '4px' }}>
                      {card.label} {active ? '· 已筛选' : ''}
                    </div>
                    <div style={{ fontSize: '22px', fontWeight: 800, color: meta.color }}>
                      {card.count}
                      <span style={{ fontSize: '12px', fontWeight: 500, marginLeft: '4px', color: '#64748b' }}>条</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 总体应对建议 */}
            {riskData.actionable_recommendations && riskData.actionable_recommendations.length > 0 && (
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: '10px',
                  background: '#eff6ff',
                  border: '1px solid #bfdbfe',
                  marginBottom: '16px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    fontWeight: 700,
                    color: '#1e40af',
                    marginBottom: '8px',
                  }}
                >
                  <Scale size={15} /> 总体应对与质疑建议
                </div>
                <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '13px', color: '#1e3a8a', lineHeight: 1.75 }}>
                  {riskData.actionable_recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* 风险条款详情卡片列表 */}
            {filteredRisks.length === 0 ? (
              <div
                style={{
                  padding: '28px',
                  textAlign: 'center',
                  background: '#f8fafc',
                  borderRadius: '10px',
                  border: '1px solid var(--color-border)',
                  fontSize: '13px',
                  color: '#64748b',
                }}
              >
                当前筛选等级下暂无风险条款
                {severityFilter !== 'all' && (
                  <button
                    onClick={() => setSeverityFilter('all')}
                    style={{
                      marginLeft: '10px',
                      padding: '3px 10px',
                      borderRadius: '5px',
                      border: '1px solid var(--color-primary)',
                      background: 'white',
                      color: 'var(--color-primary)',
                      cursor: 'pointer',
                      fontSize: '12px',
                    }}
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
                      style={{
                        borderRadius: '10px',
                        border: `1px solid ${meta.border}`,
                        borderLeft: `4px solid ${meta.color}`,
                        background: 'white',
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
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 700,
                            padding: '2px 8px',
                            borderRadius: '4px',
                            background: meta.badgeBg,
                            color: meta.color,
                          }}
                        >
                          {meta.label}
                        </span>
                        <span
                          style={{
                            fontSize: '11px',
                            fontWeight: 600,
                            padding: '2px 8px',
                            borderRadius: '4px',
                            background: '#f1f5f9',
                            color: '#334155',
                          }}
                        >
                          {catLabel}
                        </span>
                        <span style={{ fontSize: '14px', fontWeight: 700, color: '#0f172a' }}>
                          {risk.title || catLabel}
                        </span>
                        {locationText && (
                          <span
                            style={{
                              fontSize: '11px',
                              color: '#64748b',
                              marginLeft: 'auto',
                              background: '#f8fafc',
                              padding: '2px 8px',
                              borderRadius: '4px',
                              border: '1px solid #e2e8f0',
                            }}
                          >
                            位置：{locationText}
                          </span>
                        )}
                      </div>

                      {clauseText && (
                        <div
                          style={{
                            padding: '8px 11px',
                            background: '#f8fafc',
                            borderLeft: '3px solid #cbd5e1',
                            borderRadius: '0 6px 6px 0',
                            fontSize: '12px',
                            color: '#334155',
                            marginBottom: '10px',
                            lineHeight: 1.65,
                          }}
                        >
                          <strong style={{ color: '#475569' }}>原文条款：</strong>
                          {clauseText}
                        </div>
                      )}

                      {risk.analysis && (
                        <div style={{ fontSize: '13px', color: '#1e293b', lineHeight: 1.65, marginBottom: '8px' }}>
                          <strong style={{ color: '#475569' }}>风险分析：</strong>
                          {risk.analysis}
                        </div>
                      )}

                      {risk.legal_basis && (
                        <div style={{ fontSize: '12px', color: '#475569', lineHeight: 1.6, marginBottom: '8px' }}>
                          <strong>法律依据：</strong>
                          {risk.legal_basis}
                        </div>
                      )}

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' }}>
                        {suggestionText && (
                          <div
                            style={{
                              padding: '8px 11px',
                              borderRadius: '6px',
                              background: '#ecfdf5',
                              border: '1px solid #a7f3d0',
                              fontSize: '12px',
                              color: '#065f46',
                              lineHeight: 1.6,
                            }}
                          >
                            <strong>应对建议：</strong>
                            {suggestionText}
                          </div>
                        )}
                        {risk.negotiation_points && (
                          <div
                            style={{
                              padding: '8px 11px',
                              borderRadius: '6px',
                              background: '#fff7ed',
                              border: '1px solid #fed7aa',
                              fontSize: '12px',
                              color: '#9a3412',
                              lineHeight: 1.6,
                            }}
                          >
                            <strong>质疑 / 投诉要点：</strong>
                            {risk.negotiation_points}
                          </div>
                        )}
                      </div>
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
          <div style={{ padding: '16px', background: '#fef2f2', borderRadius: '8px', border: '1px solid #fecaca' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
              <AlertCircle size={18} color="#dc2626" />
              <span style={{ fontSize: '14px', fontWeight: 600, color: '#dc2626' }}>解读失败</span>
            </div>
            <p style={{ fontSize: '13px', color: '#dc2626' }}>{interpretResult.error || '未知错误'}</p>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '20px' }}>
            <button
              onClick={() => goToStep('interpret')}
              style={{
                padding: '8px 20px',
                background: 'white',
                border: '1px solid var(--color-border)',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '13px',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <ChevronLeft size={14} /> 返回上一步
            </button>
            <button
              onClick={handleInterpret}
              disabled={loading}
              style={{
                padding: '8px 24px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                cursor: 'pointer',
                fontSize: '13px',
                fontWeight: 500,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              {loading ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <FileSearch size={14} />}
              重新解读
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

    return (
      <div>
        {/* 顶部状态栏 + 操作工具栏 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '16px',
            padding: '14px 16px',
            background: '#f0fdf4',
            borderRadius: '10px',
            border: '1px solid #bbf7d0',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <CheckCircle2 size={18} color="#16a34a" />
            <span style={{ fontSize: '15px', fontWeight: 700, color: '#15803d' }}>
              全量招标重点解读工作台
            </span>
            {parseResult?.text_length ? (
              <span
                style={{
                  fontSize: '12px',
                  color: '#166534',
                  background: '#dcfce7',
                  padding: '2px 8px',
                  borderRadius: '999px',
                }}
              >
                全书 {parseResult.text_length.toLocaleString()} 字
              </span>
            ) : null}
            {interpretResult.warnings && interpretResult.warnings.length > 0 && (
              <span
                style={{
                  fontSize: '12px',
                  color: '#b45309',
                  background: '#fef3c7',
                  padding: '2px 8px',
                  borderRadius: '999px',
                }}
              >
                {interpretResult.warnings.length} 条提示
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button
              onClick={handleInterpret}
              disabled={anyBusy}
              style={{
                padding: '6px 12px',
                background: 'var(--color-primary)',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                cursor: anyBusy ? 'not-allowed' : 'pointer',
                fontSize: '12px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                opacity: anyBusy ? 0.65 : 1,
              }}
            >
              {loading ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <RefreshCw size={13} />}
              重新全量解读
            </button>

            <button
              onClick={handleExtractKeyPoints}
              disabled={anyBusy}
              style={{
                padding: '6px 12px',
                background: 'white',
                color: '#1d4ed8',
                border: '1px solid #93c5fd',
                borderRadius: '6px',
                cursor: anyBusy ? 'not-allowed' : 'pointer',
                fontSize: '12px',
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                opacity: anyBusy ? 0.65 : 1,
              }}
            >
              {kpLoading ? <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Sparkles size={13} />}
              单独刷新重点提炼
            </button>

            <button
              onClick={() => handleExport('markdown')}
              disabled={exportingFormat !== null}
              style={{
                padding: '6px 12px',
                background: 'white',
                color: '#334155',
                border: '1px solid #cbd5e1',
                borderRadius: '6px',
                cursor: exportingFormat !== null ? 'not-allowed' : 'pointer',
                fontSize: '12px',
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              {exportingFormat === 'markdown' ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={13} />
              )}
              导出 Markdown 报告
            </button>

            <button
              onClick={() => handleExport('html')}
              disabled={exportingFormat !== null}
              style={{
                padding: '6px 12px',
                background: 'white',
                color: '#334155',
                border: '1px solid #cbd5e1',
                borderRadius: '6px',
                cursor: exportingFormat !== null ? 'not-allowed' : 'pointer',
                fontSize: '12px',
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
              }}
            >
              {exportingFormat === 'html' ? (
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Download size={13} />
              )}
              导出 HTML 报告
            </button>
          </div>
        </div>

        {/* 重跑全量解读时的内联进度条 */}
        {loading && taskInfo && (
          <div
            style={{
              marginBottom: '16px',
              padding: '12px 16px',
              background: '#eff6ff',
              borderRadius: '10px',
              border: '1px solid #bfdbfe',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '6px',
                fontSize: '13px',
                color: '#1e40af',
                fontWeight: 600,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                {taskInfo.message || '正在重新执行全量深度解读...'}
              </span>
              <span>{Math.round((taskInfo.progress || 0) * 100)}%</span>
            </div>
            <div style={{ height: '6px', background: '#dbeafe', borderRadius: '3px', overflow: 'hidden' }}>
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

        {/* 6 张高对比度核心指标概览卡片 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(168px, 1fr))',
            gap: '12px',
            marginBottom: '20px',
          }}
        >
          {/* 1. 提炼总要点 */}
          <div
            onClick={() => {
              setActiveTab('key_points');
              setQuickFilter('all');
            }}
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#eff6ff',
              border: '1px solid #bfdbfe',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 600, color: '#1e40af' }}>提炼总要点</span>
              <Layers size={15} color="#2563eb" />
            </div>
            <div style={{ fontSize: '24px', fontWeight: 800, color: '#1d4ed8', lineHeight: 1.2 }}>
              {kpiMetrics.totalPoints !== null ? kpiMetrics.totalPoints : '-'}
            </div>
            <div style={{ fontSize: '11px', color: '#3b82f6', marginTop: '4px' }}>
              {kpiMetrics.totalPoints !== null ? '6大类条目级覆盖' : '点击下方一键提炼'}
            </div>
          </div>

          {/* 2. ★ 实质性废标参数（红色强调） */}
          <div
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
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#fef2f2',
              border: '1px solid #fca5a5',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#b91c1c' }}>★ 实质性废标参数</span>
              <Star size={15} color="#dc2626" />
            </div>
            <div style={{ fontSize: '24px', fontWeight: 800, color: '#dc2626', lineHeight: 1.2 }}>
              {kpiMetrics.starCount !== null ? kpiMetrics.starCount : '-'}
            </div>
            <div style={{ fontSize: '11px', color: '#b91c1c', marginTop: '4px' }}>
              不满足将直接废标
            </div>
          </div>

          {/* 3. ▲ 重要技术参数（琥珀色） */}
          <div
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
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#92400e' }}>▲ 重要技术参数</span>
              <AlertTriangle size={15} color="#d97706" />
            </div>
            <div style={{ fontSize: '24px', fontWeight: 800, color: '#b45309', lineHeight: 1.2 }}>
              {kpiMetrics.triangleCount !== null ? kpiMetrics.triangleCount : '-'}
            </div>
            <div style={{ fontSize: '11px', color: '#b45309', marginTop: '4px' }}>
              负偏离将重点扣分
            </div>
          </div>

          {/* 4. 资格与废标红线 */}
          <div
            onClick={() => {
              if (keyPoints) {
                setActiveTab('key_points');
                setQuickFilter('redline');
              } else {
                setActiveTab('mandatory');
                setMandatorySectionFilter('disqualification');
              }
            }}
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#fff1f2',
              border: '1px solid #fda4af',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#9f1239' }}>资格与废标红线</span>
              <ShieldAlert size={15} color="#be123c" />
            </div>
            <div style={{ fontSize: '24px', fontWeight: 800, color: '#be123c', lineHeight: 1.2 }}>
              {kpiMetrics.disqCount !== null ? kpiMetrics.disqCount : '-'}
            </div>
            <div style={{ fontSize: '11px', color: '#be123c', marginTop: '4px' }}>
              {kpiMetrics.qualTotalCount !== null
                ? `共 ${kpiMetrics.qualTotalCount} 条资格门槛`
                : '资格与符合性红线'}
            </div>
          </div>

          {/* 5. 评分细则（项数/总分） */}
          <div
            onClick={() => setActiveTab('scoring_matrix')}
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#ecfdf5',
              border: '1px solid #6ee7b7',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#065f46' }}>评分细则（项/分）</span>
              <Award size={15} color="#059669" />
            </div>
            <div style={{ fontSize: '22px', fontWeight: 800, color: '#047857', lineHeight: 1.25 }}>
              {kpiMetrics.scoringCount} 项
              <span style={{ fontSize: '14px', fontWeight: 700, marginLeft: '5px', color: '#059669' }}>
                / {formatScore(kpiMetrics.scoringTotal)}分
              </span>
            </div>
            <div style={{ fontSize: '11px', color: '#047857', marginTop: '4px' }}>
              点击查看评分矩阵
            </div>
          </div>

          {/* 6. 排他/高风险预警 */}
          <div
            onClick={() => setActiveTab('risk_alert')}
            style={{
              padding: '14px 16px',
              borderRadius: '10px',
              background: '#fff7ed',
              border: '1px solid #fdba74',
              cursor: 'pointer',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: '#9a3412' }}>排他/高风险预警</span>
              <Flag size={15} color="#ea580c" />
            </div>
            <div style={{ fontSize: '24px', fontWeight: 800, color: '#c2410c', lineHeight: 1.2 }}>
              {kpiMetrics.highRiskCount}
            </div>
            <div style={{ fontSize: '11px', color: '#c2410c', marginTop: '4px' }}>
              致命及高风险条款
            </div>
          </div>
        </div>

        {/* 5 个结果视图切换标签页 */}
        <div
          style={{
            display: 'flex',
            gap: '6px',
            borderBottom: '2px solid #e2e8f0',
            marginBottom: '20px',
            overflowX: 'auto',
          }}
        >
          {tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                onClick={() => setActiveTab(tab.key)}
                style={{
                  padding: '10px 16px',
                  background: active ? '#eff6ff' : 'transparent',
                  border: 'none',
                  borderBottom: active ? '2px solid var(--color-primary)' : '2px solid transparent',
                  marginBottom: '-2px',
                  borderRadius: '8px 8px 0 0',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: active ? 700 : 500,
                  color: active ? 'var(--color-primary)' : '#475569',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '7px',
                  whiteSpace: 'nowrap',
                  transition: 'all 0.15s',
                }}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 600,
                      padding: '1px 7px',
                      borderRadius: '999px',
                      background: active ? 'var(--color-primary)' : '#e2e8f0',
                      color: active ? 'white' : '#475569',
                    }}
                  >
                    {tab.badge}
                  </span>
                )}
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
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginTop: '24px',
            paddingTop: '16px',
            borderTop: '1px solid #e2e8f0',
          }}
        >
          <button
            onClick={() => goToStep('interpret')}
            style={{
              padding: '8px 18px',
              background: 'white',
              border: '1px solid var(--color-border)',
              borderRadius: '6px',
              cursor: 'pointer',
              fontSize: '13px',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              color: '#334155',
            }}
          >
            <ChevronLeft size={14} /> 返回上一步
          </button>
          <div style={{ fontSize: '12px', color: '#64748b' }}>
            重点提炼、实质性要求与评分矩阵已持久化，将自动同步至「Step 2 投标生成」与「标书合规审查」
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="page-fade-in">
      <StepHeader
        step={1}
        title="招标解读"
        subtitle="上传招标文件，AI全量提炼6大类具体要点、实质性要求与红线、评分矩阵、风险预警与15维度全景"
        color="#3b82f6"
        nextPath="/generate"
        nextLabel="下一步：投标生成"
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
          <AlertCircle size={16} color="#d97706" style={{ flexShrink: 0 }} />
          <span>请先在最上方导航栏的「项目」下拉框中选择或新建一个投标项目，再上传招标文件开始解读。</span>
        </div>
      )}

      <div style={{ display: 'flex', gap: '8px', marginBottom: '20px' }}>
        {STEP_CONFIG.map((step, i) => {
          const isCurrent = i === stepIndex;
          const reachableMax = Math.max(stepIndex, maxReachableStepIndex);
          const isReachable = !loading && !restoring && i <= reachableMax;
          const isDone = isStepCompleted(step.key);
          const canClick = isReachable && !isCurrent;
          const Icon = step.icon;
          return (
            <div
              key={step.key}
              onClick={() => goToStep(step.key)}
              role="button"
              tabIndex={canClick ? 0 : -1}
              title={
                isCurrent
                  ? `当前步骤：${step.label}`
                  : canClick
                    ? `点击切换到「${step.label}」`
                    : loading || restoring
                      ? '正在处理中，请稍候'
                      : '请先完成前置步骤'
              }
              onKeyDown={(e) => {
                if (canClick && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  goToStep(step.key);
                }
              }}
              style={{
                flex: 1,
                padding: '10px 12px',
                borderRadius: '8px',
                textAlign: 'center',
                fontSize: '13px',
                fontWeight: 500,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                background: isCurrent
                  ? 'var(--color-primary)'
                  : isDone || isReachable
                    ? '#eff6ff'
                    : 'var(--color-surface)',
                color: isCurrent
                  ? 'white'
                  : isDone || isReachable
                    ? 'var(--color-primary)'
                    : 'var(--color-text-secondary)',
                border: `1px solid ${isCurrent ? 'var(--color-primary)' : isDone || isReachable ? '#bfdbfe' : 'var(--color-border)'}`,
                cursor: canClick ? 'pointer' : 'default',
                transition: 'all 0.2s',
              }}
            >
              {!isCurrent && isDone ? <CheckCircle2 size={14} /> : <Icon size={14} />}
              {step.label}
            </div>
          );
        })}
      </div>

      <div
        style={{
          background: 'var(--color-surface)',
          borderRadius: '12px',
          padding: '28px',
          border: '1px solid var(--color-border)',
        }}
      >
        {restoring ? (
          <div style={{ textAlign: 'center', padding: '40px' }}>
            <Loader2
              size={28}
              color="var(--color-primary)"
              style={{ animation: 'spin 1s linear infinite', margin: '0 auto 12px' }}
            />
            <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>正在恢复项目状态...</p>
          </div>
        ) : (
          currentStep === 'upload' && (
            <>
              <div
                style={{
                  border: `2px dashed ${dragOver ? 'var(--color-primary)' : 'var(--color-border)'}`,
                  borderRadius: '12px',
                  padding: '40px',
                  textAlign: 'center',
                  cursor: 'pointer',
                  background: dragOver ? '#eff6ff' : 'transparent',
                  transition: 'all 0.2s',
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
                <Upload
                  size={36}
                  color="var(--color-text-secondary)"
                  style={{ margin: '0 auto 12px' }}
                />
                <p style={{ fontSize: '15px', fontWeight: 500, color: 'var(--color-text)' }}>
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
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: '8px',
                    }}
                  >
                    <h4 style={{ fontSize: '13px', fontWeight: 600 }}>待上传文件 ({files.length})</h4>
                    <button
                      onClick={() => setFiles([])}
                      style={{
                        fontSize: '12px',
                        color: '#dc2626',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                      }}
                    >
                      清空全部
                    </button>
                  </div>
                  {files.map((f, i) => (
                    <div
                      key={i}
                      style={{
                        padding: '8px 12px',
                        background: '#f8fafc',
                        borderRadius: '6px',
                        border: '1px solid var(--color-border)',
                        marginBottom: '6px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                      }}
                    >
                      <File size={16} color="var(--color-primary)" />
                      <span style={{ flex: 1, fontSize: '13px' }}>{f.name}</span>
                      <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                        {formatFileSize(f.size)}
                      </span>
                      <button
                        onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                        style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8' }}
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <button
                    onClick={handleUpload}
                    disabled={loading || !selectedProjectId}
                    style={{
                      marginTop: '12px',
                      width: '100%',
                      padding: '10px',
                      background: 'var(--color-primary)',
                      color: 'white',
                      border: 'none',
                      borderRadius: '8px',
                      cursor: loading || !selectedProjectId ? 'not-allowed' : 'pointer',
                      fontSize: '14px',
                      fontWeight: 500,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px',
                      opacity: !selectedProjectId ? 0.5 : 1,
                    }}
                  >
                    {loading ? (
                      <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                    ) : (
                      <Upload size={14} />
                    )}
                    {loading ? '上传中...' : `上传 ${files.length} 个文件`}
                  </button>
                </div>
              )}

              {documents.length > 0 && (
                <div
                  style={{
                    marginTop: '20px',
                    padding: '14px',
                    background: '#f0fdf4',
                    borderRadius: '8px',
                    border: '1px solid #bbf7d0',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                    <CheckCircle2 size={16} color="#16a34a" />
                    <span style={{ fontSize: '13px', fontWeight: 600, color: '#16a34a' }}>
                      已上传 {documents.length} 个文件
                    </span>
                  </div>
                  {documents.map((d) => (
                    <div
                      key={d.id}
                      style={{
                        fontSize: '12px',
                        color: 'var(--color-text-secondary)',
                        padding: '2px 0',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <FileText size={12} /> {d.file_name} ({formatFileSize(d.file_size)}){' '}
                      {d.parsed ? '✓ 已解析' : ''}
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px' }}>
                    <button
                      onClick={() => goToStep('parse')}
                      style={{
                        padding: '6px 14px',
                        background: 'white',
                        color: '#334155',
                        border: '1px solid var(--color-border)',
                        borderRadius: '6px',
                        cursor: 'pointer',
                        fontSize: '12px',
                        fontWeight: 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      前往解析文件 <ChevronRight size={14} />
                    </button>
                    {hasInterpretResult && (
                      <button
                        onClick={() => goToStep('done')}
                        style={{
                          padding: '6px 14px',
                          background: 'var(--color-primary)',
                          color: 'white',
                          border: 'none',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          fontWeight: 500,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                      >
                        <CheckCircle2 size={14} /> 返回解读结果
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )
        )}

        {!restoring && currentStep === 'parse' && (
          <>
            <div style={{ marginBottom: '16px' }}>
              <h4 style={{ fontSize: '14px', fontWeight: 600, marginBottom: '10px' }}>
                已上传文件 ({documents.length})
              </h4>
              {documents.map((d) => (
                <div
                  key={d.id}
                  style={{
                    padding: '10px 14px',
                    background: d.parsed ? '#f0fdf4' : '#f8fafc',
                    borderRadius: '8px',
                    border: `1px solid ${d.parsed ? '#bbf7d0' : 'var(--color-border)'}`,
                    marginBottom: '8px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                  }}
                >
                  <FileText size={18} color={d.parsed ? '#16a34a' : 'var(--color-primary)'} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: '13px', fontWeight: 500 }}>{d.file_name}</div>
                    <div style={{ fontSize: '11px', color: 'var(--color-text-secondary)' }}>
                      {formatFileSize(d.file_size)} {d.parsed ? '· 已解析' : '· 待解析'}
                    </div>
                  </div>
                  <button
                    onClick={() => handlePreviewDoc(d.id, d.file_name)}
                    style={{
                      padding: '4px 10px',
                      background: 'white',
                      border: '1px solid var(--color-border)',
                      borderRadius: '4px',
                      cursor: 'pointer',
                      fontSize: '12px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      color: 'var(--color-primary)',
                    }}
                  >
                    <Eye size={12} /> 预览
                  </button>
                </div>
              ))}
            </div>

            {loading ? (
              <div style={{ textAlign: 'center', padding: '40px' }}>
                <Loader2
                  size={32}
                  color="var(--color-primary)"
                  style={{ animation: 'spin 1s linear infinite', margin: '0 auto 12px' }}
                />
                <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
                  正在解析文件，提取文本和表格...
                </p>
                {taskInfo && (
                  <div style={{ marginTop: '14px', maxWidth: '420px', margin: '14px auto 0' }}>
                    <div style={{ height: '6px', background: '#e2e8f0', borderRadius: '3px', overflow: 'hidden' }}>
                      <div
                        style={{
                          width: `${Math.round((taskInfo.progress || 0) * 100)}%`,
                          height: '100%',
                          background: 'var(--color-primary)',
                          transition: 'width 0.5s',
                        }}
                      />
                    </div>
                    <p style={{ fontSize: '12px', color: '#94a3b8', marginTop: '6px' }}>
                      {taskInfo.message || '处理中...'}
                    </p>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: '#94a3b8', marginTop: '10px' }}>
                  大文件解析可能需要几分钟，可离开本页，任务在后台继续执行
                </p>
              </div>
            ) : parseResult ? (
              <div>
                <div
                  style={{
                    marginBottom: '16px',
                    padding: '14px',
                    background: '#f0fdf4',
                    borderRadius: '8px',
                    border: '1px solid #bbf7d0',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                    <CheckCircle2 size={16} color="#16a34a" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: '#16a34a' }}>文件解析完成</span>
                  </div>
                  <div
                    style={{
                      fontSize: '13px',
                      color: 'var(--color-text-secondary)',
                      display: 'flex',
                      gap: '20px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <span>文本长度: {parseResult.text_length?.toLocaleString()} 字</span>
                    <span>表格数: {parseResult.tables_count}</span>
                    <span>章节数: {parseResult.sections_count}</span>
                  </div>
                </div>

                {parseResult.sections && parseResult.sections.length > 0 && (
                  <div style={{ marginBottom: '16px' }}>
                    <h4 style={{ fontSize: '13px', fontWeight: 600, marginBottom: '8px' }}>章节结构</h4>
                    <div
                      style={{
                        background: '#f8fafc',
                        borderRadius: '8px',
                        padding: '12px',
                        border: '1px solid var(--color-border)',
                        maxHeight: '200px',
                        overflow: 'auto',
                      }}
                    >
                      {parseResult.sections.map((s, i) => (
                        <div
                          key={i}
                          style={{
                            paddingLeft: `${(s.level - 1) * 20}px`,
                            fontSize: '13px',
                            paddingTop: '2px',
                            paddingBottom: '2px',
                            color: 'var(--color-text-secondary)',
                          }}
                        >
                          <span style={{ color: 'var(--color-primary)', marginRight: '6px' }}>H{s.level}</span>
                          {s.title}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '16px', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => goToStep('upload')}
                    style={{
                      padding: '8px 20px',
                      background: 'white',
                      border: '1px solid var(--color-border)',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                    }}
                  >
                    <ChevronLeft size={14} /> 重新上传
                  </button>
                  <button
                    onClick={handleParse}
                    style={{
                      padding: '8px 20px',
                      background: 'white',
                      color: 'var(--color-primary)',
                      border: '1px solid #93c5fd',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      fontWeight: 500,
                    }}
                  >
                    重新解析
                  </button>
                  <button
                    onClick={() => goToStep('interpret')}
                    style={{
                      padding: '8px 20px',
                      background: hasInterpretResult ? 'white' : 'var(--color-primary)',
                      color: hasInterpretResult ? '#334155' : 'white',
                      border: hasInterpretResult ? '1px solid var(--color-border)' : 'none',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      fontWeight: 500,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                    }}
                  >
                    前往 AI 解读 <ChevronRight size={14} />
                  </button>
                  {hasInterpretResult && (
                    <button
                      onClick={() => goToStep('done')}
                      style={{
                        padding: '8px 24px',
                        background: 'var(--color-primary)',
                        color: 'white',
                        border: 'none',
                        borderRadius: '6px',
                        cursor: 'pointer',
                        fontSize: '13px',
                        fontWeight: 500,
                        display: 'flex',
                        alignItems: 'center',
                        gap: '5px',
                      }}
                    >
                      <CheckCircle2 size={14} /> 返回解读结果
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ textAlign: 'center', padding: '32px' }}>
                <FileText size={32} color="var(--color-text-secondary)" style={{ margin: '0 auto 12px' }} />
                <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
                  文件已上传，点击下方按钮开始解析
                </p>
                <div style={{ display: 'flex', justifyContent: 'center', gap: '10px' }}>
                  <button
                    onClick={() => goToStep('upload')}
                    style={{
                      padding: '10px 20px',
                      background: 'white',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                    }}
                  >
                    <ChevronLeft size={14} /> 继续上传
                  </button>
                  <button
                    onClick={handleParse}
                    style={{
                      padding: '10px 32px',
                      background: 'var(--color-primary)',
                      color: 'white',
                      border: 'none',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontSize: '14px',
                      fontWeight: 500,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <FileSearch size={16} /> 开始解析
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {!restoring && currentStep === 'interpret' && (
          <>
            {parseResult && (
              <div
                style={{
                  marginBottom: '16px',
                  padding: '10px 14px',
                  background: '#f0fdf4',
                  borderRadius: '8px',
                  border: '1px solid #bbf7d0',
                  fontSize: '13px',
                  color: '#16a34a',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <CheckCircle2 size={14} />
                解析完成: {parseResult.text_length?.toLocaleString()} 字 | {parseResult.tables_count} 表格 |{' '}
                {parseResult.sections_count} 章节
              </div>
            )}

            <div style={{ marginBottom: '16px' }}>
              <h4 style={{ fontSize: '13px', fontWeight: 600, marginBottom: '8px' }}>已解析文件</h4>
              {documents
                .filter((d) => d.parsed)
                .map((d) => (
                  <div
                    key={d.id}
                    style={{
                      padding: '8px 12px',
                      background: '#f8fafc',
                      borderRadius: '6px',
                      border: '1px solid var(--color-border)',
                      marginBottom: '6px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '10px',
                    }}
                  >
                    <FileText size={16} color="#16a34a" />
                    <span style={{ flex: 1, fontSize: '13px' }}>{d.file_name}</span>
                    <button
                      onClick={() => handlePreviewDoc(d.id, d.file_name)}
                      style={{
                        padding: '4px 10px',
                        background: 'white',
                        border: '1px solid var(--color-border)',
                        borderRadius: '4px',
                        cursor: 'pointer',
                        fontSize: '12px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                        color: 'var(--color-primary)',
                      }}
                    >
                      <Eye size={12} /> 查看内容
                    </button>
                  </div>
                ))}
            </div>

            {loading ? (
              <div style={{ textAlign: 'center', padding: '40px' }}>
                <Loader2
                  size={32}
                  color="var(--color-primary)"
                  style={{ animation: 'spin 1s linear infinite', margin: '0 auto 12px' }}
                />
                <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)' }}>
                  正在进行全量 AI 解读（15维度 + 6大类重点提炼），请稍候...
                </p>
                {taskInfo && (
                  <div style={{ marginTop: '14px', maxWidth: '420px', margin: '14px auto 0' }}>
                    <div style={{ height: '6px', background: '#e2e8f0', borderRadius: '3px', overflow: 'hidden' }}>
                      <div
                        style={{
                          width: `${Math.round((taskInfo.progress || 0) * 100)}%`,
                          height: '100%',
                          background: 'var(--color-primary)',
                          transition: 'width 0.5s',
                        }}
                      />
                    </div>
                    <p style={{ fontSize: '12px', color: '#94a3b8', marginTop: '6px' }}>
                      {taskInfo.message || '处理中...'}
                    </p>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: '#94a3b8', marginTop: '10px' }}>
                  此过程可能需要 1-3 分钟；重跑解读会非破坏合并，不会丢失已提取的关键信息
                </p>
              </div>
            ) : (
              <div style={{ textAlign: 'center', padding: '24px' }}>
                <FileSearch size={32} color="var(--color-primary)" style={{ margin: '0 auto 12px' }} />
                <p style={{ fontSize: '14px', color: 'var(--color-text-secondary)', marginBottom: '16px' }}>
                  文件解析完成，点击下方按钮执行全书深度 AI 重点解读
                </p>
                <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => goToStep('parse')}
                    style={{
                      padding: '10px 20px',
                      background: 'white',
                      border: '1px solid var(--color-border)',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                    }}
                  >
                    <ChevronLeft size={14} /> 返回解析
                  </button>
                  <button
                    onClick={handleInterpret}
                    style={{
                      padding: '10px 28px',
                      background: hasInterpretResult ? 'white' : 'var(--color-primary)',
                      color: hasInterpretResult ? 'var(--color-primary)' : 'white',
                      border: hasInterpretResult ? '1px solid #93c5fd' : 'none',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      fontSize: '14px',
                      fontWeight: 500,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    <FileSearch size={16} /> {hasInterpretResult ? '重新全量 AI 解读' : '开始全量 AI 解读'}
                  </button>
                  {hasInterpretResult && (
                    <button
                      onClick={() => goToStep('done')}
                      style={{
                        padding: '10px 28px',
                        background: 'var(--color-primary)',
                        color: 'white',
                        border: 'none',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        fontSize: '14px',
                        fontWeight: 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <CheckCircle2 size={16} /> 返回完成页（查看解读结果）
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
            style={{
              marginTop: '16px',
              padding: '12px',
              background: '#fffbeb',
              borderRadius: '8px',
              border: '1px solid #fde68a',
              color: '#b45309',
              fontSize: '13px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600, marginBottom: '6px' }}>
              <AlertCircle size={14} /> 提示（{notices.length}）
            </div>
            {notices.map((n, i) => (
              <div key={i} style={{ padding: '2px 0' }}>
                {n}
              </div>
            ))}
          </div>
        )}

        {error && (
          <div
            style={{
              marginTop: '16px',
              padding: '12px',
              background: '#fef2f2',
              borderRadius: '8px',
              border: '1px solid #fecaca',
              color: '#dc2626',
              fontSize: '13px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <AlertCircle size={16} /> {error}
          </div>
        )}
      </div>

      {previewDoc && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0,0,0,0.5)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
          onClick={() => setPreviewDoc(null)}
        >
          <div
            style={{
              width: '80%',
              maxWidth: '900px',
              maxHeight: '85vh',
              background: 'white',
              borderRadius: '12px',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: '16px 20px',
                borderBottom: '1px solid var(--color-border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FileText size={18} color="var(--color-primary)" />
                <span style={{ fontSize: '15px', fontWeight: 600 }}>{previewDoc.name}</span>
              </div>
              <button
                onClick={() => setPreviewDoc(null)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#94a3b8' }}
              >
                <X size={20} />
              </button>
            </div>
            <div
              style={{
                padding: '12px 20px',
                background: '#f8fafc',
                borderBottom: '1px solid var(--color-border)',
                fontSize: '12px',
                color: 'var(--color-text-secondary)',
                display: 'flex',
                gap: '16px',
                flexWrap: 'wrap',
              }}
            >
              {Object.entries(previewDoc.metadata).map(([k, v]) => (
                <span key={k}>
                  {k}: {String(v)}
                </span>
              ))}
            </div>
            <div style={{ flex: 1, overflow: 'auto', padding: '20px' }}>
              <pre
                style={{
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  fontSize: '13px',
                  lineHeight: 1.8,
                  color: 'var(--color-text)',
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
