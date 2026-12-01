import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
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
  Search,
  Download,
  RefreshCw,
  Sparkles,
  Star,
  Award,
  FileCheck,
  Clock,
  Scale,
  ListChecks,
  Briefcase,
  Send,
  Flag,
  Trash2,
  StopCircle,
  ArrowRight,
  Settings,
} from 'lucide-react';
import {
  interpretApi,
  generateApi,
  llmApi,
  tasksApi,
  getApiErrorMessage,
  isLlmConfigErrorMessage,
  type BackgroundTaskResponse,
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
import { useTaskStore } from '../stores/taskStore';
import { useResponsive } from '../hooks/useResponsive';
import { hasPermission } from '../utils/permissions';
import StepHeader from '../components/common/StepHeader';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';

type Step = 'upload' | 'parse' | 'interpret' | 'done';
type ResultTab = 'key_points' | 'mandatory' | 'scoring_matrix' | 'risk_alert' | 'dimensions';
type TechParamLevelFilter = 'all' | 'star' | 'triangle';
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
  taskId: string;
  progress: number;
  message: string;
}

interface PollInitialSnapshot {
  progress?: number;
  message?: string;
  immediate?: boolean;
}

const STEP_CONFIG: Array<{ key: Step; label: string; icon: typeof Upload }> = [
  { key: 'upload', label: '上传文件', icon: Upload },
  { key: 'parse', label: '解析文件', icon: FileText },
  { key: 'interpret', label: 'AI解读', icon: FileSearch },
  { key: 'done', label: '完成', icon: CheckCircle2 },
];

const DOC_METADATA_LABELS: Record<string, string> = {
  file_name: '文件名',
  filename: '文件名',
  file_type: '文件格式',
  format: '文件格式',
  ext: '文件格式',
  page_count: '总页数',
  pages: '总页数',
  tables_count: '识别表格',
  table_count: '识别表格',
  sections_count: '识别章节',
  section_count: '识别章节',
  text_length: '提取字数',
  char_count: '提取字数',
  word_count: '提取字数',
  paragraphs_count: '段落数',
  paragraph_count: '段落数',
  ocr_used: '图片文字识别',
  ocr_pages: '图片识别页数',
  title: '文档标题',
  author: '作者',
  subject: '主题',
  created: '创建时间',
  modified: '修改时间',
};

function formatDocMetadataEntries(
  metadata: Record<string, unknown>,
): Array<{ key: string; label: string; value: string }> {
  const result: Array<{ key: string; label: string; value: string }> = [];
  for (const [rawKey, rawVal] of Object.entries(metadata || {})) {
    if (!rawKey || rawKey.startsWith('_')) continue;
    const label = DOC_METADATA_LABELS[rawKey.toLowerCase()];
    if (!label) continue;
    if (rawVal === null || rawVal === undefined || rawVal === '') continue;
    if (typeof rawVal === 'object') continue;
    const value =
      typeof rawVal === 'boolean'
        ? rawVal
          ? '已启用'
          : '未启用'
        : typeof rawVal === 'number'
          ? rawVal.toLocaleString()
          : String(rawVal).trim();
    if (!value) continue;
    result.push({ key: rawKey, label, value });
  }
  return result;
}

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

function isNonEmptyDimensionFieldValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function isValidDimensionEntry(val: unknown): boolean {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  if ('error' in rec) return false;
  return Object.values(rec).some(isNonEmptyDimensionFieldValue);
}

function hasValidDimensions(dims: unknown): boolean {
  if (!dims || typeof dims !== 'object' || Array.isArray(dims)) return false;
  return Object.entries(dims as Record<string, unknown>).some(
    ([k, v]) => !k.startsWith('_') && isValidDimensionEntry(v),
  );
}

function hasValidKeyPoints(kp: TenderKeyPoints | null | undefined): boolean {
  if (!kp) return false;
  return (
    kp.mandatory_technical.length +
      kp.qualification_redlines.length +
      kp.scoring_points.length +
      kp.commercial_contract.length +
      kp.submission_format.length +
      kp.risk_clarification.length >
    0
  );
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
  if (computedTotal === 0) return null;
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
      total_points:
        typeof rawSummary.total_points === 'number' && rawSummary.total_points > 0
          ? rawSummary.total_points
          : computedTotal,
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

  const hard_qualifications: NormalizedHardQualification[] = (kp?.qualification_redlines || [])
    .filter((qr) => !qr.is_disqualification)
    .map((qr, idx) => ({
      id: qr.id || `HQ-${String(idx + 1).padStart(3, '0')}`,
      type: qr.category || '资格门槛',
      content: qr.requirement || '-',
      clause_no: qr.clause_no || '',
      evidence_required: qr.evidence_required || '',
      is_disqualification: false,
    }));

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

const DEFAULT_COLLAPSED_KP_SECTIONS: Record<string, boolean> = {
  qualification_redlines: true,
  scoring_points: true,
  commercial_contract: true,
  submission_format: true,
  risk_clarification: true,
};

function formatDimensionFieldLabel(key: string): string {
  if (FIELD_LABELS[key]) return FIELD_LABELS[key];
  const cleaned = key.replace(/_+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : key;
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

const DIMENSION_ORDER = [
  'project_info',
  'timeline',
  'deposit',
  'opening',
  'buyer_info',
  'contacts',
  'qualification',
  'disqualification',
  'scoring',
  'evaluation',
  'technical',
  'commercial',
  'contract',
  'competition',
  'risk',
];

export default function InterpretPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { isMobile } = useResponsive();
  const [files, setFiles] = useState<File[]>([]);
  const { currentProjectId, projects, refreshProjects, user, authRequired } = useAppStore();
  const canManageLlm = hasPermission(user, 'settings.llm', authRequired);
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
  const [kpCategoryFilter, setKpCategoryFilter] = useState<'all' | KpSectionKey>('all');
  const [kpEvidenceOnly, setKpEvidenceOnly] = useState(false);
  const [kpTechLevelFilter, setKpTechLevelFilter] = useState<TechParamLevelFilter>('all');
  const [mandatorySearch, setMandatorySearch] = useState('');
  const [mandatoryMarkerFilter, setMandatoryMarkerFilter] = useState<MandatoryMarkerFilter>('all');
  const [mandatorySectionFilter, setMandatorySectionFilter] = useState<MandatorySectionFilter>('all');
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>('all');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(() => ({
    ...DEFAULT_COLLAPSED_KP_SECTIONS,
  }));
  const [collapsedMandatoryBlocks, setCollapsedMandatoryBlocks] = useState<Record<string, boolean>>({
    qualifications: true,
    commercial: true,
  });
  const [expandedRiskKeys, setExpandedRiskKeys] = useState<Record<string, boolean>>({});
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [kpLoading, setKpLoading] = useState(false);
  const [mandatoryLoading, setMandatoryLoading] = useState(false);
  const [matrixLoading, setMatrixLoading] = useState(false);
  const [riskLoading, setRiskLoading] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'markdown' | 'html' | null>(null);
  const [cancellingTask, setCancellingTask] = useState(false);
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);
  const [replaceInterpret, setReplaceInterpret] = useState(false);
  const [llmReady, setLlmReady] = useState<boolean | null>(null);
  const [llmGuideDismissed, setLlmGuideDismissed] = useState(false);

  const [error, setError] = useState<string>('');
  const [restoreError, setRestoreError] = useState<string>('');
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
  const taskRunSeqRef = useRef(0);
  const restoreSeqRef = useRef(0);
  const projectSeqRef = useRef(0);
  const pendingRouteNoticesRef = useRef<string[]>(
    Array.isArray((location.state as { notices?: unknown } | null)?.notices)
      ? ((location.state as { notices: unknown[] }).notices || []).map((x) => String(x)).filter(Boolean)
      : [],
  );

  useEffect(() => {
    pollCancelRef.current = false;
    let cancelled = false;
    llmApi
      .getReadiness()
      .then((res) => {
        if (!cancelled && typeof res.data?.llm_ready === 'boolean') {
          setLlmReady(res.data.llm_ready);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      pollCancelRef.current = true;
      projectSeqRef.current += 1;
      restoreSeqRef.current += 1;
      pollSessionRef.current += 1;
      taskRunSeqRef.current += 1;
    };
  }, []);

  const resetAnalysisStates = useCallback(() => {
    setFiles([]);
    setDocuments([]);
    setParseResult(null);
    setInterpretResult(null);
    setDimensions(null);
    setKeyPoints(null);
    setMandatoryData(null);
    setScoringMatrix(null);
    setRiskFlags(null);
    setSearchQuery('');
    setKpCategoryFilter('all');
    setKpEvidenceOnly(false);
    setKpTechLevelFilter('all');
    setMandatorySearch('');
    setMandatoryMarkerFilter('all');
    setMandatorySectionFilter('all');
    setSeverityFilter('all');
    setCollapsedSections({ ...DEFAULT_COLLAPSED_KP_SECTIONS });
    setShowExportMenu(false);
    setActiveTab('key_points');
    setKpLoading(false);
    setMandatoryLoading(false);
    setMatrixLoading(false);
    setRiskLoading(false);
    setExportingFormat(null);
    setCancellingTask(false);
    setConfirmDeleteDocId(null);
    setDeletingDocId(null);
    setReplaceInterpret(false);
    setPreviewDoc(null);
    setError('');
    setRestoreError('');
    setNotices([]);
    setTaskInfo(null);
  }, []);

  const loadDocuments = useCallback(
    async (projectId: string, expectedSeq?: number): Promise<DocInfo[]> => {
      if (!projectId) return [];
      const reqSeq = expectedSeq ?? projectSeqRef.current;
      try {
        const res = await interpretApi.listDocuments(projectId);
        if (projectSeqRef.current !== reqSeq) return [];
        const rawDocs: DocInfo[] = Array.isArray(res.data.documents) ? res.data.documents : [];
        const tenderDocs = rawDocs.filter((d) => String(d.type || '').toLowerCase() !== 'bid');
        setDocuments(tenderDocs);
        return tenderDocs;
      } catch {
        return [];
      }
    },
    [],
  );

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const getReconnectSnapshot = (taskId: string): PollInitialSnapshot => {
    const existing = useTaskStore.getState().activeTasks.find((t) => t.task_id === taskId);
    return {
      progress: typeof existing?.progress === 'number' ? existing.progress : undefined,
      message: existing?.progress_message || undefined,
      immediate: true,
    };
  };

  /** 轮询后台任务直到完成/失败；返回 task.result，取消或切换项目时返回 null */
  const pollTask = useCallback(
    async (
      taskId: string,
      expectedSeq: number,
      initialSnapshot?: PollInitialSnapshot,
    ): Promise<unknown | null> => {
      const mySession = ++pollSessionRef.current;
      const initProgress =
        typeof initialSnapshot?.progress === 'number' && Number.isFinite(initialSnapshot.progress)
          ? initialSnapshot.progress
          : 0;
      const initMessage =
        initialSnapshot?.message && initialSnapshot.message.trim()
          ? initialSnapshot.message
          : initialSnapshot?.immediate
            ? '正在恢复任务进度...'
            : '任务已提交，等待启动...';
      setTaskInfo({ taskId, progress: initProgress, message: initMessage });

      let networkErrors = 0;
      const immediate = Boolean(initialSnapshot?.immediate);
      // 最多轮询30分钟（2s x 900），覆盖大文件解析与全量深度解读
      for (let i = 0; i < 900; i++) {
        if (
          pollCancelRef.current ||
          pollSessionRef.current !== mySession ||
          projectSeqRef.current !== expectedSeq
        ) {
          return null;
        }
        if (i > 0 || !immediate) {
          await sleep(2000);
          if (
            pollCancelRef.current ||
            pollSessionRef.current !== mySession ||
            projectSeqRef.current !== expectedSeq
          ) {
            return null;
          }
        }
        let t: {
          status: string;
          progress: number;
          progress_message: string;
          result: unknown;
          error: string | null;
        };
        try {
          const res = await interpretApi.getTask(taskId);
          if (
            pollCancelRef.current ||
            pollSessionRef.current !== mySession ||
            projectSeqRef.current !== expectedSeq
          ) {
            return null;
          }
          t = res.data;
          networkErrors = 0;
        } catch {
          networkErrors += 1;
          if (networkErrors >= 5) {
            throw new Error('无法获取任务进度，请检查后端服务是否正常运行');
          }
          continue;
        }
        setTaskInfo({
          taskId,
          progress: typeof t.progress === 'number' ? t.progress : 0,
          message: t.progress_message || '',
        });
        if (t.status === 'completed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          return t.result;
        }
        if (t.status === 'failed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          throw new Error(t.error || '任务执行失败');
        }
        if (t.status === 'cancelled') {
          useTaskStore.getState().markTaskConsumed(taskId);
          throw new Error('任务已取消');
        }
      }
      throw new Error('任务执行超时，请稍后重试');
    },
    [],
  );

  const syncPersistedAnalysisSnapshot = useCallback(
    async (projectId: string, reqSeq: number, options?: { includeMandatory?: boolean }) => {
      try {
        const syncRes = await interpretApi.getAnalysis(projectId);
        if (projectSeqRef.current !== reqSeq) return;
        const syncAnalysis = syncRes.data.analysis;
        if (syncAnalysis) {
          const syncDimsRaw = stripInternalKeys(syncAnalysis.dimensions);
          const syncDims = hasValidDimensions(syncDimsRaw) ? syncDimsRaw : null;
          const syncKp = normalizeKeyPoints(syncAnalysis.key_points);
          const syncSm = normalizeScoringMatrix(syncAnalysis.scoring_matrix);
          const syncRf = normalizeRiskFlags(syncAnalysis.risk_flags);
          if (syncDims) setDimensions(syncDims);
          if (syncKp) setKeyPoints(syncKp);
          if (syncSm) setScoringMatrix(syncSm);
          if (syncRf) setRiskFlags(syncRf);
          if (syncDims || syncKp || syncSm || syncRf) {
            setInterpretResult((prev) => ({
              ...(prev || { success: true }),
              success: true,
              data: {
                ...(prev?.data || {}),
                dimensions: syncDims ?? prev?.data?.dimensions,
                key_points: syncKp ?? prev?.data?.key_points,
                scoring_matrix: syncSm ?? prev?.data?.scoring_matrix,
                risk_flags: syncRf ?? prev?.data?.risk_flags,
              },
            }));
          }
        }
      } catch {
        /* ignore silent sync error */
      }

      if (options?.includeMandatory) {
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
            if (projectSeqRef.current !== reqSeq) return;
            const mPayload = mRes.data?.data;
            if (mRes.data?.has_data && mPayload && typeof mPayload === 'object' && !Array.isArray(mPayload)) {
              setMandatoryData(mPayload as Record<string, unknown>);
            }
          }
        } catch {
          /* ignore silent mandatory sync error */
        }
      }
    },
    [],
  );

  const applyParseCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      result: (ParseResult & { success?: boolean; error?: string; warnings?: string[] }) | null,
    ) => {
      if (result === null || projectSeqRef.current !== reqSeq) return;
      await loadDocuments(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
      if (result.success === false) {
        setError(result.error || '解析失败');
        return;
      }
      setParseResult(result);
      if (result.warnings && result.warnings.length > 0) {
        setNotices(result.warnings);
      }
      void useAppStore.getState().refreshProjects().catch(() => undefined);
      setCurrentStep('interpret');
    },
    [loadDocuments],
  );

  const applyInterpretCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      result: InterpretResult | null,
      options: {
        reqReplace: boolean;
        prevHasValidResult: boolean;
        prevDimensions: Record<string, unknown> | null;
        prevKeyPoints: TenderKeyPoints | null;
        prevScoringMatrix: ScoringMatrixData | null;
        prevRiskFlags: RiskAlertData | null;
      },
    ) => {
      if (result === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
      if (result.success === false) {
        setError(result.error || '解读失败');
        if (result.warnings && result.warnings.length > 0) {
          setNotices(result.warnings);
        }
        if (!options.prevHasValidResult) {
          setCurrentStep('interpret');
        }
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
      const nextDimsRaw = stripInternalKeys(payload.dimensions);
      const nextDims = hasValidDimensions(nextDimsRaw) ? nextDimsRaw : null;
      const nextKp = normalizeKeyPoints(payload.key_points);
      const nextSm = normalizeScoringMatrix(payload.scoring_matrix);
      const nextRf = normalizeRiskFlags(payload.risk_flags);

      const mergedDims = options.reqReplace
        ? nextDims
        : nextDims ?? (hasValidDimensions(options.prevDimensions) ? options.prevDimensions : null);
      const mergedKp = options.reqReplace
        ? nextKp
        : nextKp ?? (hasValidKeyPoints(options.prevKeyPoints) ? options.prevKeyPoints : null);

      if (!hasValidDimensions(mergedDims) && !hasValidKeyPoints(mergedKp)) {
        setError(
          result.error ||
            (Array.isArray(result.warnings) && result.warnings[0]) ||
            'AI 解读未提取到有效维度或重点条款，请检查模型配置后重试',
        );
        if (result.warnings && result.warnings.length > 0) {
          setNotices(result.warnings);
        }
        if (!options.prevHasValidResult) {
          setCurrentStep('interpret');
        }
        return;
      }

      if (options.reqReplace) {
        setDimensions(mergedDims);
        setKeyPoints(mergedKp);
        setScoringMatrix(nextSm);
        setRiskFlags(nextRf);
        setReplaceInterpret(false);
      } else {
        if (nextDims) setDimensions(nextDims);
        if (nextKp) setKeyPoints(nextKp);
        if (nextSm) setScoringMatrix(nextSm);
        if (nextRf) setRiskFlags(nextRf);
      }

      setInterpretResult({
        ...result,
        success: true,
        data: {
          ...payload,
          dimensions: mergedDims ?? undefined,
          key_points: mergedKp,
          scoring_matrix: options.reqReplace ? nextSm : nextSm ?? options.prevScoringMatrix,
          risk_flags: options.reqReplace ? nextRf : nextRf ?? options.prevRiskFlags,
        },
      });
      if (result.warnings && result.warnings.length > 0) {
        setNotices(result.warnings);
      } else {
        setNotices([]);
      }
      try {
        await useAppStore.getState().refreshProjects();
      } catch {
        /* ignore project list refresh error */
      }
      if (projectSeqRef.current !== reqSeq) return;
      setActiveTab('key_points');
      setCurrentStep('done');
    },
    [],
  );

  const applyKeyPointsCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      body:
        | {
            success?: boolean;
            data?: TenderKeyPoints | null;
            error?: string | null;
            warnings?: string[];
          }
        | null,
    ) => {
      if (body === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
      if (body.success === false) {
        setError(body.error || '重点提炼失败');
        if (Array.isArray(body.warnings) && body.warnings.length > 0) {
          setNotices(body.warnings);
        }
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
            key_points: nextKp,
          },
        }));
        await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq);
        if (projectSeqRef.current !== reqSeq) return;
        try {
          await useAppStore.getState().refreshProjects();
        } catch {
          /* ignore project list refresh error */
        }
        if (projectSeqRef.current !== reqSeq) return;
        setCurrentStep('done');
      } else {
        setError(body.error || body.warnings?.[0] || '未提炼到有效招标重点，请检查模型配置或重试');
      }
      setNotices(body.warnings && body.warnings.length > 0 ? body.warnings : []);
      setActiveTab('key_points');
    },
    [syncPersistedAnalysisSnapshot],
  );

  const applyScoringMatrixCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      body:
        | {
            success?: boolean;
            data?: ScoringMatrixData | null;
            error?: string | null;
            warnings?: string[];
          }
        | null,
    ) => {
      if (body === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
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
            : { success: true, data: { scoring_matrix: nextSm } },
        );
        setNotices([]);
        await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq);
      } else {
        setError('未提取到有效评分项，请检查招标文件是否包含评分标准');
      }
    },
    [syncPersistedAnalysisSnapshot],
  );

  const applyRiskAlertCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      body:
        | {
            success?: boolean;
            data?: RiskAlertData | null;
            error?: string | null;
            warnings?: string[];
          }
        | null,
    ) => {
      if (body === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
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
            : { success: true, data: { risk_flags: nextRf } },
        );
        setNotices([]);
        await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq);
      }
    },
    [syncPersistedAnalysisSnapshot],
  );

  const applyMandatoryCompletion = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      body:
        | {
            success?: boolean;
            data?: Record<string, unknown> | null;
            error?: string | null;
            warnings?: string[];
          }
        | null,
    ) => {
      if (body === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
      if (body?.success === false) {
        setError(body.error || '全书 ★/▲ 深度扫描核验失败');
        return;
      }
      const payload =
        body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
          ? body.data
          : body && typeof body === 'object' && !Array.isArray(body) && !('success' in body)
            ? (body as Record<string, unknown>)
            : null;
      if (payload) {
        setMandatoryData(payload);
        setMandatoryMarkerFilter('all');
        setMandatorySectionFilter('all');
      } else {
        await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq, { includeMandatory: true });
        if (projectSeqRef.current !== reqSeq) return;
      }
      setNotices(Array.isArray(body?.warnings) && body.warnings.length > 0 ? body.warnings : []);
      setActiveTab('mandatory');
    },
    [syncPersistedAnalysisSnapshot],
  );

  const resumeActiveTask = useCallback(
    async (
      projectId: string,
      activeTask: BackgroundTaskResponse,
      reqSeq: number,
      ctxState: {
        hasAnyAnalysis: boolean;
        dimensions: Record<string, unknown> | null;
        keyPoints: TenderKeyPoints | null;
        scoringMatrix: ScoringMatrixData | null;
        riskFlags: RiskAlertData | null;
      },
    ) => {
      const taskType = activeTask.task_type || '';
      const myRunToken = ++taskRunSeqRef.current;
      const snapshot: PollInitialSnapshot = {
        progress: typeof activeTask.progress === 'number' ? activeTask.progress : 0,
        message: activeTask.progress_message || '',
        immediate: true,
      };
      useTaskStore.getState().notifyTaskStarted({
        task_id: activeTask.task_id,
        task_type: taskType,
        project_id: projectId,
        status: 'running',
        progress: snapshot.progress,
        progress_message: snapshot.message,
      });

      if (taskType === 'tender_parse') {
        setCurrentStep('parse');
        setLoading(true);
        setRestoring(false);
        try {
          const result = (await pollTask(activeTask.task_id, reqSeq, snapshot)) as
            | (ParseResult & { success?: boolean; error?: string; warnings?: string[] })
            | null;
          await applyParseCompletion(projectId, reqSeq, result);
        } catch (e: unknown) {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            setError(getApiErrorMessage(e, '解析失败'));
          }
        } finally {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            setLoading(false);
            setTaskInfo(null);
            setCancellingTask(false);
          }
        }
        return;
      }

      if (taskType === 'tender_interpret') {
        setCurrentStep(ctxState.hasAnyAnalysis ? 'done' : 'interpret');
        setLoading(true);
        setRestoring(false);
        try {
          const result = (await pollTask(activeTask.task_id, reqSeq, snapshot)) as InterpretResult | null;
          await applyInterpretCompletion(projectId, reqSeq, result, {
            reqReplace: false,
            prevHasValidResult: ctxState.hasAnyAnalysis,
            prevDimensions: ctxState.dimensions,
            prevKeyPoints: ctxState.keyPoints,
            prevScoringMatrix: ctxState.scoringMatrix,
            prevRiskFlags: ctxState.riskFlags,
          });
        } catch (e: unknown) {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            setError(getApiErrorMessage(e, '解读失败'));
          }
        } finally {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            setLoading(false);
            setTaskInfo(null);
            setCancellingTask(false);
          }
        }
        return;
      }

      if (
        taskType === 'interpret_key_points' ||
        taskType === 'interpret_scoring_matrix' ||
        taskType === 'interpret_risk_alert' ||
        taskType === 'mandatory_extract'
      ) {
        setCurrentStep('done');
        if (!ctxState.hasAnyAnalysis) {
          setInterpretResult({
            success: true,
            data: {
              dimensions: ctxState.dimensions || undefined,
              key_points: ctxState.keyPoints,
              scoring_matrix: ctxState.scoringMatrix,
              risk_flags: ctxState.riskFlags,
            },
          });
        }
        if (taskType === 'interpret_key_points') {
          setActiveTab('key_points');
          setKpLoading(true);
        } else if (taskType === 'interpret_scoring_matrix') {
          setActiveTab('scoring_matrix');
          setMatrixLoading(true);
        } else if (taskType === 'interpret_risk_alert') {
          setActiveTab('risk_alert');
          setRiskLoading(true);
        } else if (taskType === 'mandatory_extract') {
          setActiveTab('mandatory');
          setMandatoryLoading(true);
        }
        setRestoring(false);
        try {
          const result = await pollTask(activeTask.task_id, reqSeq, snapshot);
          if (taskType === 'interpret_key_points') {
            await applyKeyPointsCompletion(
              projectId,
              reqSeq,
              result as { success?: boolean; data?: TenderKeyPoints | null; error?: string | null; warnings?: string[] } | null,
            );
          } else if (taskType === 'interpret_scoring_matrix') {
            await applyScoringMatrixCompletion(
              projectId,
              reqSeq,
              result as { success?: boolean; data?: ScoringMatrixData | null; error?: string | null; warnings?: string[] } | null,
            );
          } else if (taskType === 'interpret_risk_alert') {
            await applyRiskAlertCompletion(
              projectId,
              reqSeq,
              result as { success?: boolean; data?: RiskAlertData | null; error?: string | null; warnings?: string[] } | null,
            );
          } else if (taskType === 'mandatory_extract') {
            await applyMandatoryCompletion(
              projectId,
              reqSeq,
              result as { success?: boolean; data?: Record<string, unknown> | null; error?: string | null; warnings?: string[] } | null,
            );
          }
        } catch (e: unknown) {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            const fallbackMsg =
              taskType === 'interpret_key_points'
                ? '重点提炼失败'
                : taskType === 'interpret_scoring_matrix'
                  ? '重构评分矩阵失败'
                  : taskType === 'interpret_risk_alert'
                    ? '全书深度风险扫描失败'
                    : '全书 ★/▲ 深度扫描核验失败';
            setError(getApiErrorMessage(e, fallbackMsg));
          }
        } finally {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            if (taskType === 'interpret_key_points') setKpLoading(false);
            else if (taskType === 'interpret_scoring_matrix') setMatrixLoading(false);
            else if (taskType === 'interpret_risk_alert') setRiskLoading(false);
            else if (taskType === 'mandatory_extract') setMandatoryLoading(false);
            setTaskInfo(null);
            setCancellingTask(false);
          }
        }
      }
    },
    [
      pollTask,
      applyParseCompletion,
      applyInterpretCompletion,
      applyKeyPointsCompletion,
      applyScoringMatrixCompletion,
      applyRiskAlertCompletion,
      applyMandatoryCompletion,
    ],
  );

  const restoreProjectState = useCallback(
    async (projectId: string) => {
      const seq = ++restoreSeqRef.current;
      const reqSeq = projectSeqRef.current;
      pollSessionRef.current += 1;
      taskRunSeqRef.current += 1;
      setRestoring(true);
      setError('');
      setRestoreError('');
      const initialNotices = pendingRouteNoticesRef.current;
      pendingRouteNoticesRef.current = [];
      setNotices(initialNotices);
      try {
        const res = await interpretApi.getAnalysis(projectId);
        if (seq !== restoreSeqRef.current || reqSeq !== projectSeqRef.current) return;
        const data = res.data;

        let restoredDocs: DocInfo[] = [];
        if (data.has_documents) {
          const docRes = await interpretApi.listDocuments(projectId);
          if (seq !== restoreSeqRef.current || reqSeq !== projectSeqRef.current) return;
          const rawDocs: DocInfo[] = Array.isArray(docRes.data.documents) ? docRes.data.documents : [];
          restoredDocs = rawDocs.filter((d) => String(d.type || '').toLowerCase() !== 'bid');
          setDocuments(restoredDocs);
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
              if (seq !== restoreSeqRef.current || reqSeq !== projectSeqRef.current) return;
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

        const hasDims = hasValidDimensions(cleanDims);
        const hasKp = hasValidKeyPoints(kp);
        const hasAnyAnalysis = hasDims || hasKp;
        const validDims = hasDims ? cleanDims : null;

        // 工作流状态自动同步：后台完成切回时立即解锁左侧步骤栏与「下一步：投标生成」
        const currentProj = useAppStore.getState().projects.find((p) => p.id === projectId);
        if (
          currentProj &&
          (hasAnyAnalysis !== Boolean(currentProj.workflow?.interpret_completed) ||
            Boolean(data.has_parsed) !== Boolean(currentProj.workflow?.has_parsed_doc) ||
            Boolean(data.has_documents) !== Boolean(currentProj.workflow?.has_tender_doc))
        ) {
          void useAppStore.getState().refreshProjects().catch(() => undefined);
        }

        if (hasAnyAnalysis) {
          setDimensions(validDims);
          setKeyPoints(kp);
          setMandatoryData(restoredMandatory);
          setScoringMatrix(sm);
          setRiskFlags(rf);
          setInterpretResult({
            success: true,
            data: {
              dimensions: validDims || undefined,
              key_points: kp,
              scoring_matrix: sm,
              risk_flags: rf,
            },
          });
          if (parsedObj) {
            setParseResult(parsedObj);
          }
          setActiveTab('key_points');
          setCurrentStep('done');
        } else if (data.has_parsed) {
          setDimensions(null);
          setKeyPoints(null);
          setMandatoryData(restoredMandatory);
          setScoringMatrix(sm);
          setRiskFlags(rf);
          setInterpretResult(null);
          if (parsedObj) {
            setParseResult(parsedObj);
          }
          setCurrentStep('interpret');
        } else if (restoredDocs.length > 0) {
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

        // 自动恢复进行中的后台任务（active_task）或单次恢复刚结束任务的错误/警告（latest_task）
        const activeTask = data.active_task;
        const isActiveRunning =
          Boolean(activeTask?.task_id) &&
          (activeTask?.status === 'pending' || activeTask?.status === 'running');

        if (isActiveRunning && activeTask) {
          void resumeActiveTask(projectId, activeTask, reqSeq, {
            hasAnyAnalysis,
            dimensions: validDims,
            keyPoints: kp,
            scoringMatrix: sm,
            riskFlags: rf,
          });
        } else if (data.latest_task?.task_id) {
          const latestTask = data.latest_task;
          const taskStore = useTaskStore.getState();
          if (!taskStore.isTaskConsumed(latestTask.task_id)) {
            taskStore.markTaskConsumed(latestTask.task_id);
            if (!latestTask.success && latestTask.status !== 'cancelled') {
              setError(latestTask.error || '后台解读任务执行失败');
            }
            if (Array.isArray(latestTask.warnings) && latestTask.warnings.length > 0) {
              setNotices((prev) =>
                prev.length > 0
                  ? Array.from(new Set([...prev, ...latestTask.warnings!]))
                  : [...latestTask.warnings!],
              );
            }
          }
        }
      } catch (e: unknown) {
        if (seq !== restoreSeqRef.current || reqSeq !== projectSeqRef.current) return;
        setRestoreError(getApiErrorMessage(e, '加载项目招标解读状态失败，请检查后端服务后重试'));
      } finally {
        if (seq === restoreSeqRef.current && reqSeq === projectSeqRef.current) {
          setRestoring(false);
        }
      }
    },
    [resumeActiveTask],
  );

  useEffect(() => {
    projectSeqRef.current += 1;
    pollSessionRef.current += 1;
    taskRunSeqRef.current += 1;
    resetAnalysisStates();
    setCurrentStep('upload');
    setLoading(false);
    if (selectedProjectId) {
      void restoreProjectState(selectedProjectId);
    } else {
      restoreSeqRef.current += 1;
      setRestoring(false);
    }
  }, [selectedProjectId, resetAnalysisStates, restoreProjectState]);

  const handleUpload = async () => {
    if (files.length === 0 || !selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const filesToUpload = [...files];
    setLoading(true);
    setError('');
    try {
      await interpretApi.upload(reqProjectId, filesToUpload);
      if (projectSeqRef.current !== reqSeq) return;
      setFiles([]);
      setParseResult(null);
      await loadDocuments(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void refreshProjects().catch(() => undefined);
      setCurrentStep('parse');
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        setError(getApiErrorMessage(e, '上传失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  };

  const handleDeleteDocument = async (docId: string) => {
    if (!selectedProjectId || deletingDocId || loading) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setConfirmDeleteDocId(null);
    setDeletingDocId(docId);
    setError('');
    try {
      await interpretApi.deleteDocument(docId);
      if (projectSeqRef.current !== reqSeq) return;
      const nextDocs = await loadDocuments(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      if (nextDocs.length === 0) {
        setParseResult(null);
        if (!hasInterpretResult) {
          setCurrentStep('upload');
        }
      } else if (!nextDocs.some((d) => d.parsed)) {
        setParseResult(null);
        if (!hasInterpretResult) {
          setCurrentStep('parse');
        }
      }
      void refreshProjects().catch(() => undefined);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        setError(getApiErrorMessage(e, '删除文档失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setDeletingDocId(null);
      }
    }
  };

  /** 一键解析并立即启动全量 AI 解读（从解析页或上传后连续推进，中途取消自动中止） */
  const runParseAndInterpretChain = async (options?: { uploadFiles?: File[] }) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqReplace = replaceInterpret;
    const myRunToken = ++taskRunSeqRef.current;
    const prevHasValidResult =
      Boolean(interpretResult?.success) &&
      (hasValidDimensions(dimensions) || hasValidKeyPoints(keyPoints));
    const prevDimensions = dimensions;
    const prevKeyPoints = keyPoints;
    const prevScoringMatrix = scoringMatrix;
    const prevRiskFlags = riskFlags;

    setLoading(true);
    setError('');
    setNotices([]);
    setConfirmDeleteDocId(null);

    try {
      // 阶段 1：如携带待上传文件，先上传
      if (options?.uploadFiles && options.uploadFiles.length > 0) {
        setCurrentStep('parse');
        setTaskInfo({
          taskId: '',
          progress: 0.05,
          message: `正在上传 ${options.uploadFiles.length} 份招标文件...`,
        });
        await interpretApi.upload(reqProjectId, options.uploadFiles);
        if (projectSeqRef.current !== reqSeq) return;
        setFiles([]);
        setParseResult(null);
        await loadDocuments(reqProjectId, reqSeq);
        if (projectSeqRef.current !== reqSeq) return;
        void refreshProjects().catch(() => undefined);
      } else {
        setCurrentStep('parse');
      }

      // 阶段 2：解析文件提取文本和表格
      const parseRes = await interpretApi.parse(reqProjectId);
      if (projectSeqRef.current !== reqSeq) return;
      if (parseRes.data.task_type && parseRes.data.task_type !== 'tender_parse') {
        setError('当前项目正在执行 AI 解读任务，请等待完成或取消后再重试');
        return;
      }
      useTaskStore.getState().notifyTaskStarted({
        task_id: parseRes.data.task_id,
        task_type: parseRes.data.task_type || 'tender_parse',
        project_id: reqProjectId,
        status: 'running',
      });
      const parseSnap = parseRes.data.already_running
        ? getReconnectSnapshot(parseRes.data.task_id)
        : { progress: 0.1, message: '文件已上传，正在解析正文与表格...' };
      const parseOutcome = (await pollTask(parseRes.data.task_id, reqSeq, parseSnap)) as
        | (ParseResult & { success?: boolean; error?: string; warnings?: string[] })
        | null;
      if (parseOutcome === null || projectSeqRef.current !== reqSeq) return;
      await applyParseCompletion(reqProjectId, reqSeq, parseOutcome);
      if (projectSeqRef.current !== reqSeq || parseOutcome.success === false) return;

      // 阶段 3：无缝转入全量 AI 解读
      setCurrentStep('interpret');
      setTaskInfo({
        taskId: '',
        progress: 0.05,
        message: '解析完成，正在启动全量 AI 解读...',
      });
      const interpRes = await interpretApi.interpret(reqProjectId, reqReplace);
      if (projectSeqRef.current !== reqSeq) return;
      if (interpRes.data.task_type && interpRes.data.task_type !== 'tender_interpret') {
        setError('当前项目存在进行中的解析任务，请稍后重试');
        return;
      }
      useTaskStore.getState().notifyTaskStarted({
        task_id: interpRes.data.task_id,
        task_type: interpRes.data.task_type || 'tender_interpret',
        project_id: reqProjectId,
        status: 'running',
      });
      const interpSnap = interpRes.data.already_running
        ? getReconnectSnapshot(interpRes.data.task_id)
        : { progress: 0.08, message: '正在执行全量 AI 解读，提炼红线与评分细则...' };
      const interpOutcome = (await pollTask(interpRes.data.task_id, reqSeq, interpSnap)) as InterpretResult | null;
      await applyInterpretCompletion(reqProjectId, reqSeq, interpOutcome, {
        reqReplace,
        prevHasValidResult,
        prevDimensions,
        prevKeyPoints,
        prevScoringMatrix,
        prevRiskFlags,
      });
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '一键上传解读失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleUploadAndInterpret = async () => {
    if (files.length === 0 || !selectedProjectId || loading) return;
    await runParseAndInterpretChain({ uploadFiles: [...files] });
  };

  const handleParseAndInterpret = async () => {
    if (!selectedProjectId || loading) return;
    await runParseAndInterpretChain();
  };

  const handleCancelTask = async () => {
    if (!taskInfo?.taskId || cancellingTask) return;
    const reqSeq = projectSeqRef.current;
    const targetTaskId = taskInfo.taskId;
    setCancellingTask(true);
    try {
      await tasksApi.cancel(targetTaskId);
      if (projectSeqRef.current !== reqSeq) return;
      setTaskInfo((prev) =>
        prev && prev.taskId === targetTaskId
          ? { ...prev, message: '正在取消任务，请稍候...' }
          : prev,
      );
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        setError(getApiErrorMessage(e, '取消任务失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setCancellingTask(false);
      }
    }
  };

  const handleParse = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setLoading(true);
    setError('');
    setNotices([]);
    try {
      const res = await interpretApi.parse(reqProjectId);
      if (projectSeqRef.current !== reqSeq) return;
      if (res.data.task_type && res.data.task_type !== 'tender_parse') {
        setError('当前项目正在执行 AI 解读任务，请等待完成或取消后再解析文件');
        return;
      }
      useTaskStore.getState().notifyTaskStarted({
        task_id: res.data.task_id,
        task_type: res.data.task_type || 'tender_parse',
        project_id: reqProjectId,
        status: 'running',
      });
      const snapshot = res.data.already_running ? getReconnectSnapshot(res.data.task_id) : undefined;
      const result = (await pollTask(res.data.task_id, reqSeq, snapshot)) as
        | (ParseResult & { success?: boolean; error?: string; warnings?: string[] })
        | null;
      await applyParseCompletion(reqProjectId, reqSeq, result);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '解析失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleInterpret = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqReplace = replaceInterpret;
    const myRunToken = ++taskRunSeqRef.current;
    setLoading(true);
    setError('');
    setNotices([]);
    const prevHasValidResult =
      Boolean(interpretResult?.success) &&
      (hasValidDimensions(dimensions) || hasValidKeyPoints(keyPoints));
    const prevDimensions = dimensions;
    const prevKeyPoints = keyPoints;
    const prevScoringMatrix = scoringMatrix;
    const prevRiskFlags = riskFlags;
    try {
      const res = await interpretApi.interpret(reqProjectId, reqReplace);
      if (projectSeqRef.current !== reqSeq) return;
      if (res.data.task_type && res.data.task_type !== 'tender_interpret') {
        setError('当前项目正在解析招标文件，请等待解析完成或取消后再启动 AI 解读');
        return;
      }
      useTaskStore.getState().notifyTaskStarted({
        task_id: res.data.task_id,
        task_type: res.data.task_type || 'tender_interpret',
        project_id: reqProjectId,
        status: 'running',
      });
      const snapshot = res.data.already_running ? getReconnectSnapshot(res.data.task_id) : undefined;
      const result = (await pollTask(res.data.task_id, reqSeq, snapshot)) as InterpretResult | null;
      await applyInterpretCompletion(reqProjectId, reqSeq, result, {
        reqReplace,
        prevHasValidResult,
        prevDimensions,
        prevKeyPoints,
        prevScoringMatrix,
        prevRiskFlags,
      });
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '解读失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleExtractKeyPoints = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setKpLoading(true);
    setError('');
    try {
      const res = await interpretApi.keyPoints(reqProjectId, { asyncMode: true });
      if (projectSeqRef.current !== reqSeq) return;
      const body = res.data;
      if (body.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: body.task_id,
          task_type: body.task_type || 'interpret_key_points',
          project_id: reqProjectId,
          status: 'running',
        });
        const snapshot = body.already_running
          ? getReconnectSnapshot(body.task_id)
          : { progress: 0, message: '已提交重点提炼任务，正在启动...', immediate: false };
        const result = (await pollTask(body.task_id, reqSeq, snapshot)) as
          | {
              success?: boolean;
              data?: TenderKeyPoints | null;
              error?: string | null;
              warnings?: string[];
            }
          | null;
        await applyKeyPointsCompletion(reqProjectId, reqSeq, result);
        return;
      }
      await applyKeyPointsCompletion(reqProjectId, reqSeq, body);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '重点提炼失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setKpLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleBuildScoringMatrix = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setMatrixLoading(true);
    setError('');
    try {
      const res = await interpretApi.scoringMatrix(reqProjectId, { asyncMode: true });
      if (projectSeqRef.current !== reqSeq) return;
      const body = res.data;
      if (body.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: body.task_id,
          task_type: body.task_type || 'interpret_scoring_matrix',
          project_id: reqProjectId,
          status: 'running',
        });
        const snapshot = body.already_running
          ? getReconnectSnapshot(body.task_id)
          : { progress: 0, message: '已提交评分矩阵重构任务，正在启动...', immediate: false };
        const result = (await pollTask(body.task_id, reqSeq, snapshot)) as
          | {
              success?: boolean;
              data?: ScoringMatrixData | null;
              error?: string | null;
              warnings?: string[];
            }
          | null;
        await applyScoringMatrixCompletion(reqProjectId, reqSeq, result);
        return;
      }
      await applyScoringMatrixCompletion(reqProjectId, reqSeq, body);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '重构评分矩阵失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setMatrixLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleRiskAlert = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setRiskLoading(true);
    setError('');
    try {
      const res = await interpretApi.riskAlert(reqProjectId, { asyncMode: true });
      if (projectSeqRef.current !== reqSeq) return;
      const body = res.data;
      if (body.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: body.task_id,
          task_type: body.task_type || 'interpret_risk_alert',
          project_id: reqProjectId,
          status: 'running',
        });
        const snapshot = body.already_running
          ? getReconnectSnapshot(body.task_id)
          : { progress: 0, message: '已提交全书深度风险扫描任务，正在启动...', immediate: false };
        const result = (await pollTask(body.task_id, reqSeq, snapshot)) as
          | {
              success?: boolean;
              data?: RiskAlertData | null;
              error?: string | null;
              warnings?: string[];
            }
          | null;
        await applyRiskAlertCompletion(reqProjectId, reqSeq, result);
        return;
      }
      await applyRiskAlertCompletion(reqProjectId, reqSeq, body);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '全书深度风险扫描失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setRiskLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleExtractMandatory = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setMandatoryLoading(true);
    setError('');
    try {
      const res = await generateApi.mandatoryExtract(reqProjectId, { asyncMode: true });
      if (projectSeqRef.current !== reqSeq) return;
      const body = res.data as {
        success?: boolean;
        data?: Record<string, unknown> | null;
        error?: string;
        warnings?: string[];
        task_id?: string;
        task_type?: string;
        status?: string;
        already_running?: boolean;
      };
      if (body?.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: body.task_id,
          task_type: body.task_type || 'mandatory_extract',
          project_id: reqProjectId,
          status: 'running',
        });
        const snapshot = body.already_running
          ? getReconnectSnapshot(body.task_id)
          : { progress: 0, message: '已提交全书 ★/▲ 深度扫描任务，正在启动...', immediate: false };
        const result = (await pollTask(body.task_id, reqSeq, snapshot)) as
          | {
              success?: boolean;
              data?: Record<string, unknown> | null;
              error?: string | null;
              warnings?: string[];
            }
          | null;
        await applyMandatoryCompletion(reqProjectId, reqSeq, result);
        return;
      }
      await applyMandatoryCompletion(reqProjectId, reqSeq, body);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setError(getApiErrorMessage(e, '全书 ★/▲ 深度扫描核验失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setMandatoryLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleExport = async (format: 'markdown' | 'html') => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setExportingFormat(format);
    setError('');
    try {
      const res = await interpretApi.exportReport(reqProjectId, format);
      if (projectSeqRef.current !== reqSeq) return;
      const mimeType =
        format === 'html' ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8';
      const blob =
        res.data instanceof Blob ? res.data : new Blob([res.data], { type: mimeType });
      const url = window.URL.createObjectURL(blob);
      const proj = projects.find((p) => p.id === reqProjectId);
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
      if (projectSeqRef.current !== reqSeq) return;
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
      if (projectSeqRef.current === reqSeq) {
        setError(detailMsg || getApiErrorMessage(e, '导出报告失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setExportingFormat(null);
      }
    }
  };

  const visibleDocuments = useMemo(
    () => documents.filter((d) => String(d.type || '').toLowerCase() !== 'bid'),
    [documents],
  );
  const parsedDocCount = useMemo(
    () => visibleDocuments.filter((d) => d.parsed).length,
    [visibleDocuments],
  );
  const unparsedDocCount = useMemo(
    () => visibleDocuments.filter((d) => !d.parsed).length,
    [visibleDocuments],
  );
  const hasUnparsedDocs = unparsedDocCount > 0;

  const dimensionCount = useMemo(() => {
    if (!dimensions) return 0;
    return Object.entries(dimensions).filter(
      ([key, val]) => !key.startsWith('_') && isValidDimensionEntry(val),
    ).length;
  }, [dimensions]);

  const hasInterpretResult =
    Boolean(interpretResult?.success) &&
    (dimensionCount > 0 || Boolean(keyPoints && keyPoints.summary.total_points > 0));
  const hasParsedDocs = Boolean(parseResult || visibleDocuments.some((d) => d.parsed));

  // 根据项目已有数据计算可访问的最高步骤，确保完成后查看前面步骤仍可随时返回「完成」页
  const maxReachableStepIndex = useMemo(() => {
    if (hasInterpretResult) return 3;
    if (hasParsedDocs) return 2;
    if (visibleDocuments.length > 0) return 1;
    return 0;
  }, [hasInterpretResult, hasParsedDocs, visibleDocuments.length]);

  const isStepCompleted = useCallback(
    (stepKey: Step) => {
      switch (stepKey) {
        case 'upload':
          return visibleDocuments.length > 0 || hasParsedDocs || hasInterpretResult;
        case 'parse':
          return hasParsedDocs || hasInterpretResult;
        case 'interpret':
          return hasInterpretResult;
        case 'done':
          return hasInterpretResult;
        default:
          return false;
      }
    },
    [visibleDocuments.length, hasParsedDocs, hasInterpretResult],
  );

  const goToStep = (step: Step) => {
    if (loading || restoring || restoreError) return;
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
    const reqSeq = projectSeqRef.current;
    try {
      const res = await interpretApi.getDocument(docId);
      if (projectSeqRef.current !== reqSeq) return;
      const data = res.data;
      setPreviewDoc({
        name: docName,
        content: data.parsed_content || '（文件尚未解析，请先执行解析步骤）',
        metadata: data.doc_metadata || {},
      });
    } catch {
      if (projectSeqRef.current === reqSeq) {
        setPreviewDoc({ name: docName, content: '加载失败', metadata: {} });
      }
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

  // Tab 1 实时搜索 + 佐证过滤 + 技术参数级别细分计算（分类芯片计数不受当前选中的单类过滤影响，方便随时切换）
  const filteredKeyPoints = useMemo(() => {
    if (!keyPoints) {
      return {
        mandatory_technical: [] as MandatoryTechnicalPoint[],
        qualification_redlines: [] as QualificationRedlinePoint[],
        scoring_points: [] as ScoringKeyPoint[],
        commercial_contract: [] as CommercialContractPoint[],
        submission_format: [] as SubmissionFormatPoint[],
        risk_clarification: [] as RiskClarificationPoint[],
        baseMatches: 0,
        totalMatches: 0,
      };
    }

    const kw = searchQuery.trim();

    const mandatory_technical_base = keyPoints.mandatory_technical.filter((item) => {
      if (kpEvidenceOnly && !item.evidence_required?.trim()) {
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

    const mandatory_technical = mandatory_technical_base.filter((item) => {
      if (kpTechLevelFilter === 'star') {
        return item.level === 'star' || Boolean(item.marker?.includes('★'));
      }
      if (kpTechLevelFilter === 'triangle') {
        return (
          item.level !== 'star' &&
          !item.marker?.includes('★') &&
          (item.level === 'triangle' || Boolean(item.marker?.includes('▲')))
        );
      }
      return true;
    });

    const qualification_redlines = keyPoints.qualification_redlines.filter((item) => {
      if (kpEvidenceOnly && !item.evidence_required?.trim()) return false;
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
      if (kpEvidenceOnly && !item.evidence_or_focus?.trim()) return false;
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
      if (kpEvidenceOnly) return false;
      return matchesSearch(kw, [item.id, item.clause_no, item.topic, item.value, item.detail]);
    });

    const submission_format = keyPoints.submission_format.filter((item) => {
      if (kpEvidenceOnly) return false;
      return matchesSearch(kw, [
        item.id,
        item.clause_no,
        item.topic,
        item.requirement,
        item.deadline_or_location,
      ]);
    });

    const risk_clarification = keyPoints.risk_clarification.filter((item) => {
      if (kpEvidenceOnly) return false;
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

    const baseMatches =
      mandatory_technical.length +
      qualification_redlines.length +
      scoring_points.length +
      commercial_contract.length +
      submission_format.length +
      risk_clarification.length;

    const sectionCountsMap: Record<KpSectionKey, number> = {
      mandatory_technical: mandatory_technical.length,
      qualification_redlines: qualification_redlines.length,
      scoring_points: scoring_points.length,
      commercial_contract: commercial_contract.length,
      submission_format: submission_format.length,
      risk_clarification: risk_clarification.length,
    };

    const totalMatches =
      kpCategoryFilter === 'all' ? baseMatches : sectionCountsMap[kpCategoryFilter];

    return {
      mandatory_technical,
      qualification_redlines,
      scoring_points,
      commercial_contract,
      submission_format,
      risk_clarification,
      baseMatches,
      totalMatches,
    };
  }, [keyPoints, searchQuery, kpEvidenceOnly, kpTechLevelFilter, kpCategoryFilter]);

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

    const commercialCount = keyPoints
      ? keyPoints.commercial_contract.length
      : effectiveMandatory
        ? effectiveMandatory.commercial_redlines.length
        : 0;
    const submissionCount = keyPoints ? keyPoints.submission_format.length : 0;
    const riskTotalCount = effectiveRiskData
      ? effectiveRiskData.total_risks ?? effectiveRiskData.risks?.length ?? 0
      : keyPoints
        ? keyPoints.risk_clarification.length
        : 0;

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
      commercialCount,
      submissionCount,
      riskTotalCount,
    };
  }, [keyPoints, effectiveMandatory, effectiveScoringMatrix, effectiveRiskData]);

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
    <div style={{ width: '100%', maxWidth: '100%', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', lineHeight: 1.6 }}>
        <tbody>
          {Object.entries(fields)
            .filter(([k]) => !k.startsWith('_'))
            .map(([key, value]) => (
              <tr key={key} style={{ borderBottom: '1px solid var(--color-surface-muted)' }}>
                <td
                  style={{
                    padding: isMobile ? '8px 10px' : '9px 14px',
                    color: 'var(--color-text-secondary)',
                    fontWeight: 500,
                    whiteSpace: isMobile ? 'normal' : 'nowrap',
                    verticalAlign: 'top',
                    width: isMobile ? '104px' : '136px',
                  }}
                >
                  {formatDimensionFieldLabel(key)}
                </td>
                <td
                  style={{
                    padding: isMobile ? '8px 10px' : '9px 14px',
                    color: 'var(--color-text)',
                    verticalAlign: 'top',
                    wordBreak: 'break-word',
                  }}
                >
                  {renderValue(value)}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );

  const renderDimensionsTab = () => {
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
              暂无项目基础信息
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', margin: 0, lineHeight: 1.6 }}>
              完成招标解读后将自动整理项目概况、时间节点、保证金与开标要求等基础台账。
            </p>
          </div>
        </div>
      );
    }

    const orderedKeys = [
      ...DIMENSION_ORDER.filter((k) => k in dimensions),
      ...Object.keys(dimensions).filter((k) => !k.startsWith('_') && !DIMENSION_ORDER.includes(k)),
    ];
    const duplicateTabDims = new Set(['scoring', 'disqualification', 'risk']);
    const isDimPopulated = (key: string) => {
      const value = dimensions[key];
      const hasError = !!(
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        'error' in (value as Record<string, unknown>)
      );
      return hasError || isValidDimensionEntry(value);
    };
    const primaryKeys = orderedKeys.filter((k) => isDimPopulated(k) && !duplicateTabDims.has(k));
    const displayPrimaryKeys = primaryKeys.length > 0 ? primaryKeys : orderedKeys.filter((k) => isDimPopulated(k));
    const primaryKeySet = new Set(displayPrimaryKeys);
    const secondaryKeys = orderedKeys.filter((k) => !primaryKeySet.has(k));

    const renderDimCard = (key: string) => {
      const value = dimensions[key];
      const meta = DIMENSION_META[key] || { label: key, icon: FileText, color: '#64748b' };
      const Icon = meta.icon;
      const hasError = !!(
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        'error' in (value as Record<string, unknown>)
      );
      const hasData = isValidDimensionEntry(value);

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
    };

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))',
            gap: '14px',
          }}
        >
          {displayPrimaryKeys.map((key) => renderDimCard(key))}
        </div>

        {secondaryKeys.length > 0 && (
          <details
            className="bm-card"
            style={{ padding: '10px 14px', background: 'var(--color-surface-subtle)' }}
          >
            <summary
              style={{
                cursor: 'pointer',
                fontSize: '12.5px',
                fontWeight: 600,
                color: 'var(--color-text-secondary)',
                userSelect: 'none',
              }}
            >
              展开其余 {secondaryKeys.length} 项维度（未提及项或已在专项标签页展示）
            </summary>
            <div
              style={{
                marginTop: '12px',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))',
                gap: '14px',
              }}
            >
              {secondaryKeys.map((key) => renderDimCard(key))}
            </div>
          </details>
        )}
      </div>
    );
  };

  const renderSectionCard = (
    key: KpSectionKey,
    title: string,
    count: number,
    accentColor: string,
    badgeClass: string,
    icon: React.ReactNode,
    body: React.ReactNode,
    extraHeader?: React.ReactNode,
  ) => {
    if (kpCategoryFilter !== 'all' && kpCategoryFilter !== key) {
      return null;
    }
    const hasKeywordOrSubFilter =
      searchQuery.trim() !== '' ||
      kpEvidenceOnly ||
      (key === 'mandatory_technical' && kpTechLevelFilter !== 'all');
    const isCollapsed =
      kpCategoryFilter === key || hasKeywordOrSubFilter ? false : Boolean(collapsedSections[key]);
    if (kpCategoryFilter === 'all' && hasKeywordOrSubFilter && count === 0) {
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
            padding: isMobile ? '10px 12px' : '12px 16px',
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
                {hasKeywordOrSubFilter ? '当前筛选条件下暂无匹配条款' : '招标文件中未识别到此类具体条款'}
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
            尚未生成 6 大类重点清单
          </h3>
          <p
            style={{
              fontSize: '13px',
              color: 'var(--color-text-secondary)',
              maxWidth: '520px',
              margin: '0 auto 20px',
              lineHeight: 1.6,
            }}
          >
            提取 ★/▲ 技术参数、资格红线、评分细则、商务合同、签署递交要求与风险点。
          </p>
          <button
            type="button"
            onClick={handleExtractKeyPoints}
            disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
            className="bm-btn bm-btn-primary bm-btn-lg"
          >
            {kpLoading ? (
              <Loader2 size={16} style={{ animation: 'spin 1s linear infinite' }} />
            ) : (
              <Sparkles size={16} />
            )}
            <span>{kpLoading ? '正在提炼 6 大类要点...' : '立即提炼 6 大类要点'}</span>
          </button>
        </div>
      );
    }

    const isFiltered =
      searchQuery.trim() !== '' ||
      kpCategoryFilter !== 'all' ||
      kpEvidenceOnly ||
      kpTechLevelFilter !== 'all';

    return (
      <div>
        {/* 清爽单维度工具栏：关键词搜索 + 唯一 6 大类筛选（已去除重复标签） */}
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
            <div
              className="bm-search-box"
              style={{
                flex: isMobile ? '1 1 100%' : '1 1 320px',
                minWidth: isMobile ? 0 : '220px',
                width: isMobile ? '100%' : undefined,
              }}
            >
              <span className="bm-search-icon">
                <Search size={14} />
              </span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜条款号、设备模块、参数指标、所需证明材料或风险内容..."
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

            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <Tooltip
                content="仅筛选要求附检测报告、资质证书、授权函或业绩合同的条款。"
              >
                <button
                  type="button"
                  onClick={() => setKpEvidenceOnly((prev) => !prev)}
                  className={`bm-btn bm-btn-sm ${kpEvidenceOnly ? 'bm-btn-soft' : 'bm-btn-secondary'}`}
                >
                  <FileCheck size={13} />
                  <span>仅看需交证明材料</span>
                </button>
              </Tooltip>

              {isFiltered && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setKpCategoryFilter('all');
                    setKpEvidenceOnly(false);
                    setKpTechLevelFilter('all');
                  }}
                  className="bm-btn bm-btn-ghost bm-btn-sm"
                >
                  重置筛选
                </button>
              )}

              {kpCategoryFilter === 'all' && (() => {
                const anyCollapsed = KP_SECTIONS.some((sec) => Boolean(collapsedSections[sec.key]));
                return (
                  <button
                    type="button"
                    onClick={() => setAllSectionsCollapsed(!anyCollapsed)}
                    className="bm-btn bm-btn-ghost bm-btn-sm"
                  >
                    {anyCollapsed ? '展开全部类别' : '收起全部类别'}
                  </button>
                );
              })()}

              <Tooltip content="保留项目基础信息，仅重新提炼核心要点清单。">
                <button
                  type="button"
                  onClick={handleExtractKeyPoints}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                  className="bm-btn bm-btn-soft bm-btn-sm"
                >
                  {kpLoading ? (
                    <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>{kpLoading ? '提炼中...' : '重新提炼要点'}</span>
                </button>
              </Tooltip>
            </div>
          </div>

          <div
            className="bm-toolbar"
            style={{
              paddingTop: '10px',
              borderTop: '1px solid var(--color-border)',
            }}
          >
            <div
              className={isMobile ? 'bm-scroll-tabs' : 'bm-filter-bar'}
              style={{
                gap: '6px',
                ...(isMobile
                  ? { overflowX: 'auto', flexWrap: 'nowrap', width: '100%', paddingBottom: '2px' }
                  : {}),
              }}
              role="tablist"
              aria-label="按 6 大类筛选"
            >
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)', fontWeight: 500 }}>
                按类别筛选：
              </span>
              <button
                type="button"
                role="tab"
                aria-selected={kpCategoryFilter === 'all'}
                onClick={() => setKpCategoryFilter('all')}
                className="bm-quick-chip"
                style={{
                  height: '26px',
                  padding: '0 10px',
                  fontSize: '12px',
                  gap: '6px',
                  borderRadius: 'var(--radius-sm)',
                  borderColor: kpCategoryFilter === 'all' ? 'var(--color-primary)' : undefined,
                  background: kpCategoryFilter === 'all' ? 'var(--color-primary-light)' : undefined,
                  color: kpCategoryFilter === 'all' ? 'var(--color-primary)' : undefined,
                  fontWeight: kpCategoryFilter === 'all' ? 600 : 500,
                }}
              >
                <span>全部 6 类</span>
                <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>
                  {filteredKeyPoints.baseMatches}
                </span>
              </button>
              {KP_SECTIONS.map((sec) => {
                const cnt = kpSectionCounts[sec.key];
                const active = kpCategoryFilter === sec.key;
                return (
                  <button
                    key={sec.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setKpCategoryFilter((prev) => (prev === sec.key ? 'all' : sec.key))}
                    className="bm-quick-chip"
                    style={{
                      height: '26px',
                      padding: '0 9px',
                      fontSize: '12px',
                      gap: '6px',
                      borderRadius: 'var(--radius-sm)',
                      borderColor: active ? 'var(--color-primary)' : undefined,
                      background: active ? 'var(--color-primary-light)' : undefined,
                      color: active ? 'var(--color-primary)' : undefined,
                      fontWeight: active ? 600 : 500,
                      opacity: !active && cnt === 0 ? 0.6 : 1,
                    }}
                  >
                    <span
                      style={{
                        width: '6px',
                        height: '6px',
                        borderRadius: '50%',
                        background: sec.color,
                        flexShrink: 0,
                      }}
                    />
                    <span>{sec.shortLabel}</span>
                    <span
                      style={{
                        fontSize: '12px',
                        color: active ? 'var(--color-primary)' : 'var(--color-text-secondary)',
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

            {isFiltered && (
              <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                当前显示 <strong style={{ color: 'var(--color-text)' }}>{filteredKeyPoints.totalMatches}</strong> 条
              </span>
            )}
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
              当前筛选无结果（共 {keyPoints.summary.total_points} 条）。
            </p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setKpCategoryFilter('all');
                setKpEvidenceOnly(false);
                setKpTechLevelFilter('all');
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
          filteredKeyPoints.mandatory_technical.length,
          'var(--color-danger)',
          'bm-badge bm-badge-danger',
          <Star size={15} color="var(--color-danger)" />,
          <div
            className="bm-table-wrap"
            style={{
              border: 'none',
              borderRadius: 0,
              overflowX: 'auto',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <table className="bm-table" style={isMobile ? { minWidth: '640px' } : undefined}>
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
                  return (
                    <tr key={item.id || idx}>
                      <td style={{ verticalAlign: 'top' }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' }}>
                          <Tooltip
                            content={
                              isStar
                                ? '一票否决项，负偏离或漏交证明材料将直接废标。'
                                : isTriangle
                                  ? '重要扣分项，负偏离将扣除较高技术分。'
                                  : '常规技术要求，建议逐条响应。'
                            }
                          >
                            <span
                              className={`bm-badge ${
                                isStar ? 'bm-badge-danger' : isTriangle ? 'bm-badge-warning' : 'bm-badge-neutral'
                              }`}
                            >
                              {isStar ? '★ 废标项' : isTriangle ? '▲ 重要项' : '一般参数'}
                            </span>
                          </Tooltip>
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
                          style={{
                            fontSize: '12.5px',
                            fontWeight: 500,
                            color: 'var(--color-text-body)',
                            lineHeight: 1.5,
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
                                marginTop: '6px',
                                paddingLeft: '8px',
                                borderLeft: '2px solid var(--color-border-strong)',
                                fontSize: '12px',
                                lineHeight: 1.5,
                                color: 'var(--color-text-secondary)',
                              }}
                            >
                              原文：{item.source_quote}
                            </div>
                          )}
                      </td>
                      <td style={{ verticalAlign: 'top' }}>
                        {item.evidence_required && item.evidence_required.trim() ? (
                          <div
                            style={{
                              display: 'inline-flex',
                              alignItems: 'flex-start',
                              gap: '5px',
                              color: 'var(--color-text-body)',
                              fontSize: '12.5px',
                              lineHeight: 1.55,
                            }}
                          >
                            <FileCheck
                              size={13}
                              color="var(--color-primary)"
                              style={{ flexShrink: 0, marginTop: '3px' }}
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
          keyPoints.mandatory_technical.length > 0 ? (
            <div className="bm-segmented" role="tablist" aria-label="技术参数级别过滤">
              {(
                [
                  { key: 'all' as TechParamLevelFilter, label: '全部' },
                  {
                    key: 'star' as TechParamLevelFilter,
                    label: `★ 废标 (${keyPoints.summary.star_mandatory_count})`,
                  },
                  {
                    key: 'triangle' as TechParamLevelFilter,
                    label: `▲ 重要 (${keyPoints.summary.triangle_important_count})`,
                  },
                ]
              ).map((lv) => {
                const active = kpTechLevelFilter === lv.key;
                return (
                  <button
                    key={lv.key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setKpTechLevelFilter(lv.key)}
                    className={`bm-segmented-item${active ? ' is-active' : ''}`}
                    style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                  >
                    {lv.label}
                  </button>
                );
              })}
            </div>
          ) : undefined,
        )}

        {/* 2. 废标红线与资格门槛 */}
        {renderSectionCard(
          'qualification_redlines',
          '二、废标红线与资格门槛',
          filteredKeyPoints.qualification_redlines.length,
          'var(--color-danger)',
          'bm-badge bm-badge-danger',
          <ShieldAlert size={15} color="var(--color-danger)" />,
          <div
            className="bm-table-wrap"
            style={{
              border: 'none',
              borderRadius: 0,
              overflowX: 'auto',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <table className="bm-table" style={isMobile ? { minWidth: '640px' } : undefined}>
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
          filteredKeyPoints.scoring_points.length,
          'var(--color-success)',
          'bm-badge bm-badge-success',
          <Award size={15} color="var(--color-success)" />,
          <div
            className="bm-table-wrap"
            style={{
              border: 'none',
              borderRadius: 0,
              overflowX: 'auto',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <table className="bm-table" style={isMobile ? { minWidth: '640px' } : undefined}>
              <thead>
                <tr>
                  <th style={{ width: '130px' }}>类别 / 条款</th>
                  <th style={{ width: '170px' }}>评分项名称</th>
                  <th style={{ width: '86px', textAlign: 'center' }}>分值</th>
                  <th>拿满分具体评判标准</th>
                  <th style={{ width: '250px' }}>拿分要点 / 证明材料与建议章节</th>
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
          filteredKeyPoints.commercial_contract.length,
          'var(--color-warning)',
          'bm-badge bm-badge-warning',
          <Briefcase size={15} color="var(--color-warning)" />,
          <div
            className="bm-table-wrap"
            style={{
              border: 'none',
              borderRadius: 0,
              overflowX: 'auto',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <table className="bm-table" style={isMobile ? { minWidth: '640px' } : undefined}>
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
          filteredKeyPoints.submission_format.length,
          'var(--color-primary)',
          'bm-badge bm-badge-primary',
          <Send size={15} color="var(--color-primary)" />,
          <div
            className="bm-table-wrap"
            style={{
              border: 'none',
              borderRadius: 0,
              overflowX: 'auto',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            <table className="bm-table" style={isMobile ? { minWidth: '640px' } : undefined}>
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
        {/* 顶部操作栏 */}
        <div
          className="bm-head"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="bm-head-row">
            <div className="bm-head-title">
              <span className="bm-section-title" style={{ fontSize: '14px' }}>
                <Shield size={16} color="var(--color-warning)" />
                <span>废标红线与实质性要求核验</span>
              </span>
            </div>

            <div className="bm-head-actions">
              <Tooltip
                content="逐段检索招标书全文中的 ★/▲、废标及无效标表述并复核，避免遗漏隐藏红线。"
              >
                <button
                  type="button"
                  onClick={handleExtractMandatory}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                  className="bm-btn bm-btn-sm bm-btn-soft"
                >
                  {mandatoryLoading ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Shield size={14} />
                  )}
                  <span>{mandatoryLoading ? '正在全书扫描核验...' : '全书深度扫描隐藏红线'}</span>
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="bm-head-meta">
            {view && (
              <>
                <span className={`bm-badge ${isDeepScanned ? 'bm-badge-success' : 'bm-badge-neutral'}`}>
                  {isDeepScanned ? '已深度扫描全文' : '来自常规解读'}
                </span>
                <span className="bm-section-meta">
                  共 {view.totalCount} 项
                  {!isDeepScanned ? ' · 可执行全文扫描防止漏看隐藏红线' : ''}
                </span>
              </>
            )}
          </div>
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
              执行全书逐行检索与 AI 复核，提取强制技术参数、废标红线与资格商务底线。
            </p>
            <button
              type="button"
              onClick={handleExtractMandatory}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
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
            {/* 单层清爽搜索与板块筛选工具条 */}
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
                <div
                  className="bm-search-box"
                  style={{
                    flex: isMobile ? '1 1 100%' : '1 1 260px',
                    minWidth: isMobile ? 0 : '200px',
                    width: isMobile ? '100%' : undefined,
                  }}
                >
                  <span className="bm-search-icon">
                    <Search size={14} />
                  </span>
                  <input
                    type="text"
                    value={mandatorySearch}
                    onChange={(e) => setMandatorySearch(e.target.value)}
                    placeholder="搜编号、条款号、★/▲ 参数要求、废标条款、资格门槛或商务限额..."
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

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    flexWrap: 'wrap',
                    maxWidth: '100%',
                    minWidth: 0,
                  }}
                >
                  <div
                    className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
                    role="tablist"
                    aria-label="按板块筛选"
                    style={
                      isMobile
                        ? { maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap' }
                        : undefined
                    }
                  >
                    {(
                      [
                        { key: 'all', label: '全部', count: view.totalCount },
                        { key: 'params', label: '★/▲ 参数', count: view.mandatory_params.length },
                        { key: 'disqualification', label: '废标红线', count: view.disqualification_clauses.length },
                        { key: 'qualifications', label: '硬性资格', count: view.hard_qualifications.length },
                        { key: 'commercial', label: '商务底线', count: view.commercial_redlines.length },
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

                  {isFiltered && (
                    <button
                      type="button"
                      onClick={() => {
                        setMandatorySearch('');
                        setMandatoryMarkerFilter('all');
                        setMandatorySectionFilter('all');
                      }}
                      className="bm-btn bm-btn-ghost bm-btn-sm"
                    >
                      重置 ({filteredMandatory.totalMatches})
                    </button>
                  )}
                </div>
              </div>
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
                  当前筛选无结果（共 {view.totalCount} 项）。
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
            {showParamsSection && (() => {
              const forceOpen = mandatorySectionFilter === 'params' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.params);
              return (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '14px' }}>
                <div
                  style={{
                    padding: '11px 16px',
                    background: 'var(--color-surface)',
                    borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-danger)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setCollapsedMandatoryBlocks((prev) => ({ ...prev, params: !isCollapsed }))
                    }
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      background: 'transparent',
                      border: 'none',
                      padding: 0,
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={15} color="var(--color-text-secondary)" />
                    ) : (
                      <ChevronDown size={15} color="var(--color-text-secondary)" />
                    )}
                    <Star size={15} color="var(--color-danger)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      1. ★/▲ 强制与重要参数表
                    </span>
                    <span className="bm-badge bm-badge-danger" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.mandatory_params.length} 项
                    </span>
                  </button>
                  {!isCollapsed && view.mandatory_params.length > 0 && (
                    <div
                      className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
                      role="tablist"
                      aria-label="按参数级别筛选"
                      style={
                        isMobile
                          ? { maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap' }
                          : undefined
                      }
                    >
                      {(
                        [
                          { key: 'all', label: `全部 (${view.mandatory_params.length})` },
                          { key: 'star', label: `★ 强制 (${view.starCount})` },
                          { key: 'triangle', label: `▲ 重要 (${view.triangleCount})` },
                          ...(view.otherParamCount > 0
                            ? [{ key: 'other' as MandatoryMarkerFilter, label: `其他 (${view.otherParamCount})` }]
                            : []),
                        ] as Array<{ key: MandatoryMarkerFilter; label: string }>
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
                            style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {!isCollapsed && (
                <div
                  className="bm-table-wrap"
                  style={{
                    border: 'none',
                    borderRadius: 0,
                    overflowX: 'auto',
                    maxWidth: '100%',
                    WebkitOverflowScrolling: 'touch',
                  }}
                >
                  <table className="bm-table" style={isMobile ? { minWidth: '660px' } : undefined}>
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
                )}
              </section>
              );
            })()}

            {/* 板块 2: 废标红线条款清单 */}
            {showDisqSection && (() => {
              const forceOpen = mandatorySectionFilter === 'disqualification' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.disqualification);
              return (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '14px' }}>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedMandatoryBlocks((prev) => ({ ...prev, disqualification: !isCollapsed }))
                  }
                  style={{
                    width: '100%',
                    padding: '11px 16px',
                    background: 'var(--color-surface)',
                    border: 'none',
                    borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-danger)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {isCollapsed ? (
                      <ChevronRight size={15} color="var(--color-text-secondary)" />
                    ) : (
                      <ChevronDown size={15} color="var(--color-text-secondary)" />
                    )}
                    <ShieldAlert size={15} color="var(--color-danger)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      2. 废标红线条款清单
                    </span>
                    <span className="bm-badge bm-badge-danger" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.disqualification_clauses.length} 条
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </button>

                {!isCollapsed && (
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
                )}
              </section>
              );
            })()}

            {/* 板块 3: 硬性资格要求卡片网格 */}
            {showQualsSection && (() => {
              const forceOpen = mandatorySectionFilter === 'qualifications' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.qualifications);
              return (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '14px' }}>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedMandatoryBlocks((prev) => ({ ...prev, qualifications: !isCollapsed }))
                  }
                  style={{
                    width: '100%',
                    padding: '11px 16px',
                    background: 'var(--color-surface)',
                    border: 'none',
                    borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {isCollapsed ? (
                      <ChevronRight size={15} color="var(--color-text-secondary)" />
                    ) : (
                      <ChevronDown size={15} color="var(--color-text-secondary)" />
                    )}
                    <FileCheck size={15} color="var(--color-primary)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      3. 硬性资格要求清单
                    </span>
                    <span className="bm-badge bm-badge-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.hard_qualifications.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </button>

                {!isCollapsed && (
                <div
                  style={{
                    padding: isMobile ? '12px' : '14px 16px',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))',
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
                )}
              </section>
              );
            })()}

            {/* 板块 4: 商务与合同硬红线表格 */}
            {showCommSection && (() => {
              const forceOpen = mandatorySectionFilter === 'commercial' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.commercial);
              return (
              <section className="bm-card" style={{ overflow: 'hidden', marginBottom: '14px' }}>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedMandatoryBlocks((prev) => ({ ...prev, commercial: !isCollapsed }))
                  }
                  style={{
                    width: '100%',
                    padding: '11px 16px',
                    background: 'var(--color-surface)',
                    border: 'none',
                    borderBottom: isCollapsed ? 'none' : '1px solid var(--color-border)',
                    borderLeft: '3px solid var(--color-warning)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '8px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {isCollapsed ? (
                      <ChevronRight size={15} color="var(--color-text-secondary)" />
                    ) : (
                      <ChevronDown size={15} color="var(--color-text-secondary)" />
                    )}
                    <Briefcase size={15} color="var(--color-warning)" />
                    <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)' }}>
                      4. 商务与合同硬红线
                    </span>
                    <span className="bm-badge bm-badge-warning" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {filteredMandatory.commercial_redlines.length} 项
                    </span>
                  </div>
                  <span style={{ fontSize: '12px', color: 'var(--color-text-secondary)' }}>
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </button>

                {!isCollapsed && (
                <div
                  className="bm-table-wrap"
                  style={{
                    border: 'none',
                    borderRadius: 0,
                    overflowX: 'auto',
                    maxWidth: '100%',
                    WebkitOverflowScrolling: 'touch',
                  }}
                >
                  <table className="bm-table" style={isMobile ? { minWidth: '660px' } : undefined}>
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
                )}
              </section>
              );
            })()}
          </>
        )}
      </div>
    );
  };

  const renderScoringMatrixTab = () => {
    const matrix = effectiveScoringMatrix;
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
          className="bm-head"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="bm-head-row">
            <div className="bm-head-title">
              <span className="bm-section-title" style={{ fontSize: '14px' }}>
                <BarChart3 size={16} color="var(--color-success)" />
                <span>评分细则与权重分布</span>
              </span>
            </div>

            <div className="bm-head-actions">
              <Tooltip
                content="重新精读评标办法章节，核准各项分值、满分条件与建议应答章节。"
              >
                <button
                  type="button"
                  onClick={handleBuildScoringMatrix}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                  className="bm-btn bm-btn-sm bm-btn-soft"
                >
                  {matrixLoading ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <RefreshCw size={14} />
                  )}
                  <span>{matrixLoading ? '正在重新提取...' : '重新提取评分表'}</span>
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="bm-head-meta">
            {matrix && (
              <span
                className="bm-badge bm-badge-success"
                style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}
              >
                总分 {formatScore(matrix.total_score)} 分 · 共 {matrix.rows.length} 项
              </span>
            )}
          </div>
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
              暂未提取到评分细则表
            </div>
            <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
              从评标办法章节提取分值构成与逐项满分标准。
            </p>
            <button
              type="button"
              onClick={handleBuildScoringMatrix}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
              className="bm-btn bm-btn-primary"
            >
              {matrixLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={14} />
              )}
              <span>立即提取评分细则表</span>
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
            <div
              className="bm-table-wrap"
              style={{ overflowX: 'auto', maxWidth: '100%', WebkitOverflowScrolling: 'touch' }}
            >
              <table className="bm-table" style={isMobile ? { minWidth: '720px' } : undefined}>
                <thead>
                  <tr>
                    <th style={{ width: '60px', textAlign: 'center' }}>序号</th>
                    <th style={{ width: '110px' }}>类别</th>
                    <th style={{ width: '185px' }}>评分项</th>
                    <th style={{ width: '88px', textAlign: 'center' }}>分值</th>
                    <th>评分标准与拿满分要求</th>
                    {hasEvidenceColumn && <th style={{ width: '205px' }}>拿分要点 / 证明材料</th>}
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
          className="bm-head"
          style={{
            marginBottom: '16px',
            padding: '12px 14px',
            background: 'var(--color-surface-subtle)',
            borderRadius: '10px',
            border: '1px solid var(--color-border)',
          }}
        >
          <div className="bm-head-row">
            <div className="bm-head-title">
              <span className="bm-section-title" style={{ fontSize: '14px' }}>
                <ShieldAlert size={16} color="var(--color-danger)" />
                <span>控标排他风险与澄清建议</span>
              </span>
            </div>

            <div className="bm-head-actions">
              <Tooltip
                content="排查排他性指标、苛刻商务条款与高主观分，输出法规依据与澄清建议。"
              >
                <button
                  type="button"
                  onClick={handleRiskAlert}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                  className="bm-btn bm-btn-sm bm-btn-soft"
                >
                  {riskLoading ? (
                    <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Shield size={14} />
                  )}
                  <span>{riskLoading ? '正在全书深度扫描...' : '深度扫描排他与控标风险'}</span>
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="bm-head-meta">
            {riskData && (
              <>
                <span className={overallMeta.badgeClass}>综合等级：{overallMeta.label}</span>
                <span className="bm-section-meta">
                  共识别 {riskData.total_risks ?? allRisks.length} 条风险
                  {isDerivedOnly ? ' · 可深度扫描补充法规依据与质疑要点' : ''}
                </span>
              </>
            )}
          </div>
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
              暂未执行深度风险扫描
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
              排查排他性参数、倾向性评分及苛刻合同条款，输出应对与澄清建议。
            </p>
            <button
              type="button"
              onClick={handleRiskAlert}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
              className="bm-btn bm-btn-primary"
            >
              {riskLoading ? (
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <ShieldAlert size={14} />
              )}
              <span>立即执行深度风险扫描</span>
            </button>
          </div>
        ) : (
          <>
            {/* 紧凑单行风险等级筛选条（避免与顶部摘要栏双排 KPI 对撞） */}
            <div className="bm-filter-bar" style={{ marginBottom: '14px', maxWidth: '100%' }}>
              <div
                className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
                role="tablist"
                aria-label="按风险等级筛选"
                style={
                  isMobile
                    ? { maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap' }
                    : undefined
                }
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={severityFilter === 'all'}
                  onClick={() => setSeverityFilter('all')}
                  className={`bm-segmented-item${severityFilter === 'all' ? ' is-active' : ''}`}
                  style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
                >
                  <span>全部风险</span>
                  <span className="bm-tab-count">{allRisks.length}</span>
                </button>
                {sevCards.map((card) => {
                  const active = severityFilter === card.key;
                  return (
                    <button
                      key={card.key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSeverityFilter((prev) => (prev === card.key ? 'all' : card.key))}
                      className={`bm-segmented-item${active ? ' is-active' : ''}`}
                      style={{ height: '28px', padding: '0 10px', fontSize: '12px' }}
                    >
                      <span>{card.label}</span>
                      <span
                        className="bm-tab-count"
                        style={
                          !active && card.count > 0 && (card.key === 'critical' || card.key === 'high')
                            ? {
                                background:
                                  card.key === 'critical'
                                    ? 'var(--color-danger-light)'
                                    : 'var(--color-warning-light)',
                                color:
                                  card.key === 'critical'
                                    ? 'var(--color-danger)'
                                    : 'var(--color-warning-hover)',
                              }
                            : undefined
                        }
                      >
                        {card.count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 总体应对建议（超过 2 条时默认折叠，避免文字墙） */}
            {riskData.actionable_recommendations && riskData.actionable_recommendations.length > 0 && (
              <details
                open={riskData.actionable_recommendations.length <= 2}
                className="bm-callout bm-callout-info"
                style={{
                  marginBottom: '14px',
                  display: 'block',
                  padding: '10px 14px',
                }}
              >
                <summary
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    userSelect: 'none',
                    listStyle: 'none',
                  }}
                >
                  <Scale size={15} />
                  <span>
                    总体应对与质疑建议（共 {riskData.actionable_recommendations.length} 条）
                  </span>
                </summary>
                <ul
                  style={{
                    margin: '8px 0 0',
                    paddingLeft: '18px',
                    fontSize: '12.5px',
                    color: 'var(--color-text-body)',
                    lineHeight: 1.65,
                  }}
                >
                  {riskData.actionable_recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              </details>
            )}

            {/* 风险条款详情卡片列表（高风险默认展开，中/低风险默认展示摘要按需展开） */}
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {filteredRisks.map((risk, idx) => {
                  const riskKey = String(risk.id || `risk-${idx}`);
                  const sevKey = (risk.severity || 'medium').toLowerCase();
                  const meta = SEVERITY_META[sevKey] || SEVERITY_META.medium;
                  const catLabel =
                    (risk.category && RISK_CATEGORY_LABELS[risk.category]) || risk.category || '风险提示';
                  const clauseText = risk.content || risk.clause_content || '';
                  const locationText = risk.location || risk.clause_no || '';
                  const suggestionText = risk.suggestion || risk.action_suggestion || '';
                  const isExpanded =
                    riskKey in expandedRiskKeys ? Boolean(expandedRiskKeys[riskKey]) : sevKey === 'high';
                  const hasDetailBlocks = Boolean(
                    clauseText || risk.legal_basis || suggestionText || risk.negotiation_points,
                  );

                  return (
                    <div
                      key={riskKey}
                      className="bm-card"
                      style={{
                        borderLeft: `3px solid ${meta.color}`,
                        padding: '12px 16px',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          flexWrap: 'wrap',
                          marginBottom: risk.analysis || isExpanded ? '8px' : 0,
                        }}
                      >
                        {/* 左列：等级/类别标签与风险标题，标题过长时在本列内换行，不把右侧按钮挤到下一行 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', flex: '1 1 240px', minWidth: 0 }}>
                          <span className={meta.badgeClass}>{meta.label}</span>
                          <span className="bm-badge bm-badge-neutral" style={{ color: 'var(--color-text-body)' }}>
                            {catLabel}
                          </span>
                          <span style={{ fontSize: '13.5px', fontWeight: 600, color: 'var(--color-text)' }}>
                            {risk.title || catLabel}
                          </span>
                        </div>
                        <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                          {locationText && (
                            <span
                              className="bm-badge bm-badge-neutral"
                              style={{ fontFamily: 'var(--font-mono)' }}
                            >
                              {locationText}
                            </span>
                          )}
                          {hasDetailBlocks && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedRiskKeys((prev) => ({ ...prev, [riskKey]: !isExpanded }))
                              }
                              className="bm-btn bm-btn-ghost bm-btn-sm"
                              style={{ height: '24px', padding: '0 8px', fontSize: '12px' }}
                            >
                              {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                              <span>{isExpanded ? '收起详情' : '原文与建议'}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {risk.analysis && (
                        <div
                          style={{
                            fontSize: '13px',
                            color: 'var(--color-text)',
                            lineHeight: 1.6,
                            marginBottom: isExpanded ? '8px' : 0,
                          }}
                        >
                          <strong style={{ color: 'var(--color-text-secondary)' }}>风险分析：</strong>
                          {risk.analysis}
                        </div>
                      )}

                      {isExpanded && (
                        <>
                          {clauseText && (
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
                              <strong style={{ color: 'var(--color-text-secondary)' }}>原文条款：</strong>
                              {clauseText}
                            </div>
                          )}

                          {risk.legal_basis && (
                            <div
                              style={{
                                fontSize: '12.5px',
                                color: 'var(--color-text-secondary)',
                                lineHeight: 1.6,
                                marginBottom: '8px',
                              }}
                            >
                              <strong style={{ color: 'var(--color-text-body)' }}>法律依据：</strong>
                              {risk.legal_basis}
                            </div>
                          )}

                          {(suggestionText || risk.negotiation_points) && (
                            <div
                              style={{
                                marginTop: '8px',
                                paddingTop: '8px',
                                borderTop: '1px dashed var(--color-border)',
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))',
                                gap: '10px',
                                fontSize: '12.5px',
                                lineHeight: 1.6,
                              }}
                            >
                              {suggestionText && (
                                <div
                                  style={{
                                    padding: '8px 10px',
                                    borderRadius: '6px',
                                    background: 'var(--color-surface-subtle)',
                                    color: 'var(--color-text-body)',
                                  }}
                                >
                                  <strong style={{ color: 'var(--color-success)' }}>应对建议：</strong>
                                  {suggestionText}
                                </div>
                              )}
                              {risk.negotiation_points && (
                                <div
                                  style={{
                                    padding: '8px 10px',
                                    borderRadius: '6px',
                                    background: 'var(--color-surface-subtle)',
                                    color: 'var(--color-text-body)',
                                  }}
                                >
                                  <strong style={{ color: 'var(--color-warning-hover)' }}>质疑 / 澄清要点：</strong>
                                  {risk.negotiation_points}
                                </div>
                              )}
                            </div>
                          )}
                        </>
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
    const anyBusy = loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading;
    if (!interpretResult && !anyBusy) return null;

    if (interpretResult && !interpretResult.success && !anyBusy) {
      return (
        <>
          <div
            className="bm-callout bm-callout-danger"
            style={{
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: '1 1 260px' }}>
              <AlertCircle size={18} style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <div style={{ fontSize: '14px', fontWeight: 600, marginBottom: '4px' }}>解读失败</div>
                <p style={{ fontSize: '13px', margin: 0 }}>
                  {interpretResult.error || '未知错误'}
                  {isLlmConfigErrorMessage(interpretResult.error) && !canManageLlm
                    ? '（请联系管理员在平台设置中检查或配置 AI 模型）'
                    : ''}
                </p>
              </div>
            </div>
            {isLlmConfigErrorMessage(interpretResult.error) && canManageLlm && (
              <button
                type="button"
                onClick={() => navigate('/settings?tab=llm')}
                className="bm-btn bm-btn-secondary bm-btn-sm"
                style={{ flexShrink: 0 }}
              >
                <Settings size={13} />
                <span>前往配置 AI 模型</span>
                <ArrowRight size={13} />
              </button>
            )}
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

    const tabs: Array<{
      key: ResultTab;
      label: string;
      desc: string;
      icon: React.ReactNode;
      badge?: string | number;
    }> = [
      {
        key: 'key_points',
        label: '核心要点清单',
        desc: '技术参数、资格红线、评分、商务、递交与风险 6 大类清单',
        icon: <ListChecks size={15} />,
        badge: keyPoints ? keyPoints.summary.total_points : '待提炼',
      },
      {
        key: 'mandatory',
        label: '废标红线核验',
        desc: '汇总不可偏离的 ★/▲ 参数、废标条款、资格与商务底线',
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
        label: '评分细则表',
        desc: '分值占比、拿满分标准与建议应答章节',
        icon: <BarChart3 size={15} />,
        badge: effectiveScoringMatrix ? `${effectiveScoringMatrix.rows.length}项` : 0,
      },
      {
        key: 'risk_alert',
        label: '风险与澄清建议',
        desc: '排查排他性指标与苛刻条款，提供应对与澄清建议',
        icon: <ShieldAlert size={15} />,
        badge: effectiveRiskData ? effectiveRiskData.total_risks ?? effectiveRiskData.risks?.length ?? 0 : 0,
      },
      {
        key: 'dimensions',
        label: '项目基础信息',
        desc: '项目概况、时间节点、保证金、开标要求与联系人台账',
        icon: <BookOpen size={15} />,
        badge: dimensionCount,
      },
    ];

    return (
      <div style={{ minWidth: 0, maxWidth: '100%' }}>
        {/* 顶部简洁概览与辅助操作栏（不与主操作「下一步：投标生成」争抢视觉焦点） */}
        <div
          className="bm-head"
          style={{
            paddingBottom: '12px',
            marginBottom: '14px',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
          <div className="bm-head-row">
            <div className="bm-head-title">
              <CheckCircle2 size={17} color="var(--color-success)" style={{ flexShrink: 0 }} />
              <h3 className="bm-section-title" style={{ fontSize: '15px' }}>
                解读结果总览
              </h3>
            </div>

            <div className="bm-head-actions">
              <button
                type="button"
                onClick={() => goToStep('upload')}
                disabled={anyBusy}
                className="bm-btn bm-btn-ghost bm-btn-sm"
              >
                <Upload size={13} />
                <span>增补/重传文件</span>
              </button>

              <Tooltip content="重新分析整本招标书，刷新全部基础信息、重点清单、评分细则与风险。">
                <button
                  type="button"
                  onClick={handleInterpret}
                  disabled={anyBusy}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {loading ? (
                    <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  <span>重新解读</span>
                </button>
              </Tooltip>

              <div style={{ position: 'relative' }}>
                <button
                  type="button"
                  onClick={() => setShowExportMenu((prev) => !prev)}
                  disabled={exportingFormat !== null}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                >
                  {exportingFormat !== null ? (
                    <Loader2 size={13} style={{ animation: 'spin 1s linear infinite' }} />
                  ) : (
                    <Download size={13} />
                  )}
                  <span>{exportingFormat !== null ? '导出中...' : '导出报告'}</span>
                  <ChevronDown size={13} />
                </button>
                {showExportMenu && (
                  <>
                    {isMobile && (
                      <div
                        aria-hidden="true"
                        onClick={() => setShowExportMenu(false)}
                        style={{
                          position: 'fixed',
                          inset: 0,
                          zIndex: 139,
                          background: 'rgba(15, 23, 42, 0.35)',
                        }}
                      />
                    )}
                    <div
                      className="bm-popover"
                      style={
                        isMobile
                          ? {
                              position: 'fixed',
                              left: '12px',
                              right: '12px',
                              bottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
                              width: 'auto',
                              padding: '8px',
                              zIndex: 140,
                            }
                          : {
                              position: 'absolute',
                              right: 0,
                              top: 'calc(100% + 6px)',
                              minWidth: '210px',
                              maxWidth: 'calc(100vw - 24px)',
                              padding: '6px',
                              zIndex: 50,
                            }
                      }
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setShowExportMenu(false);
                          void handleExport('html');
                        }}
                        className="bm-menu-item"
                      >
                        <Download size={13} />
                        <span>网页报告 (.html，可打印PDF)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowExportMenu(false);
                          void handleExport('markdown');
                        }}
                        className="bm-menu-item"
                      >
                        <FileText size={13} />
                        <span>纯文本报告 (.md)</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="bm-head-meta">
            <span className="bm-badge bm-badge-neutral" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {visibleDocuments.length > 0 ? `已解析 ${visibleDocuments.length} 份文件` : '已完成解读'}
              {parseResult?.text_length ? ` · ${parseResult.text_length.toLocaleString()} 字` : ''}
            </span>
            <button
              type="button"
              onClick={() => setActiveTab('mandatory')}
              className={`bm-badge ${
                (kpiMetrics.starCount ?? 0) > 0 || (kpiMetrics.disqCount ?? 0) > 0
                  ? 'bm-badge-danger'
                  : 'bm-badge-neutral'
              }`}
              style={{ cursor: 'pointer', border: 'none', fontVariantNumeric: 'tabular-nums' }}
              title="点击切换到废标红线核验"
            >
              ★ {kpiMetrics.starCount ?? 0} / ▲ {kpiMetrics.triangleCount ?? 0} · 红线 {kpiMetrics.disqCount ?? 0}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('scoring_matrix')}
              className="bm-badge bm-badge-success"
              style={{ cursor: 'pointer', border: 'none', fontVariantNumeric: 'tabular-nums' }}
              title="点击切换到评分细则表"
            >
              评分 {kpiMetrics.scoringCount}项 / {formatScore(kpiMetrics.scoringTotal)}分
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('risk_alert')}
              className={`bm-badge ${kpiMetrics.highRiskCount > 0 ? 'bm-badge-warning' : 'bm-badge-neutral'}`}
              style={{ cursor: 'pointer', border: 'none', fontVariantNumeric: 'tabular-nums' }}
              title="点击切换到风险与澄清建议"
            >
              高风险 {kpiMetrics.highRiskCount} / 共{kpiMetrics.riskTotalCount}条
            </button>
          </div>
        </div>

        {/* 全量解读及 4 类单项后台任务的内联进度条 */}
        {anyBusy && taskInfo && (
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
                gap: '10px',
                fontSize: '13px',
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
                <span>
                  {taskInfo.message ||
                    (kpLoading
                      ? '正在提炼核心要点清单...'
                      : matrixLoading
                        ? '正在重新提取评分细则表...'
                        : riskLoading
                          ? '正在深度扫描排他与控标风险...'
                          : mandatoryLoading
                            ? '正在全书扫描隐藏废标红线...'
                            : '正在重新执行全量深度解读...')}
                </span>
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
                <span>{Math.round((taskInfo.progress || 0) * 100)}%</span>
                <button
                  type="button"
                  onClick={() => void handleCancelTask()}
                  disabled={cancellingTask}
                  className="bm-btn bm-btn-secondary bm-btn-sm"
                  style={{ height: '24px', padding: '0 8px', fontSize: '12px' }}
                >
                  <StopCircle size={12} />
                  <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                </button>
              </div>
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

        {/* 全工作台主视图标签页 */}
        <div style={{ marginBottom: '14px', maxWidth: '100%' }}>
          <div
            className="bm-tabs-underline bm-scroll-tabs"
            style={{
              overflowX: 'auto',
              flexWrap: 'nowrap',
              maxWidth: '100%',
              WebkitOverflowScrolling: 'touch',
            }}
            role="tablist"
            aria-label="招标解读结果视图"
          >
            {tabs.map((tab) => {
              const active = activeTab === tab.key;
              return (
                <Tooltip key={tab.key} content={tab.desc}>
                  <button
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
                </Tooltip>
              );
            })}
          </div>
        </div>

        {/* 当前激活标签页主体内容 */}
        {activeTab === 'key_points' && renderKeyPointsTab()}
        {activeTab === 'mandatory' && renderMandatoryTab()}
        {activeTab === 'scoring_matrix' && renderScoringMatrixTab()}
        {activeTab === 'risk_alert' && renderRiskAlertTab()}
        {activeTab === 'dimensions' && renderDimensionsTab()}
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
            subtitle="提取实质性红线、评分细则与风险要点"
            color="#2563eb"
            nextPath="/generate"
            nextLabel="下一步：投标生成"
          />
        </div>

        <PageHelpGuide id="interpret-help-guide" moduleKey="interpret" />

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
              maxWidth: '420px',
              lineHeight: 1.6,
            }}
          >
            请先在工作台或顶部栏创建或选择项目。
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
          subtitle="提取实质性红线、评分细则与风险要点"
          color="#2563eb"
          nextPath="/generate"
          nextLabel="下一步：投标生成"
        />
      </div>

      <PageHelpGuide id="interpret-help-guide" moduleKey="interpret" />

      {llmReady === false && !llmGuideDismissed && (
        <div
          className="bm-callout bm-callout-warning"
          style={{
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 280px' }}>
            <Sparkles size={16} style={{ flexShrink: 0 }} />
            <span>
              {canManageLlm
                ? '当前尚未配置默认对话模型，上传解析后执行 AI 解读前请先填写 AI 平台密钥。'
                : '当前尚未配置对话模型，暂时无法启动 AI 解读，请联系管理员完成配置。'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
            {canManageLlm && (
              <button
                type="button"
                onClick={() => navigate('/settings?tab=llm')}
                className="bm-btn bm-btn-primary bm-btn-sm"
              >
                <Settings size={13} />
                <span>前往配置 AI 模型</span>
                <ArrowRight size={13} />
              </button>
            )}
            <button
              type="button"
              onClick={() => setLlmGuideDismissed(true)}
              className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
              title="暂时收起"
              aria-label="暂时收起模型配置提示"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* 未进入完成结果页时才显示上传/解析/AI解读子步骤条，避免完成页导航堆叠 */}
      {currentStep !== 'done' && (
        <div className="bm-toolbar">
          <div
            className={`bm-segmented${isMobile ? ' bm-scroll-tabs' : ''}`}
            style={
              isMobile
                ? { maxWidth: '100%', overflowX: 'auto', flexWrap: 'nowrap' }
                : undefined
            }
            role="tablist"
            aria-label="招标解读子步骤"
          >
            {STEP_CONFIG.map((step, i) => {
              const isCurrent = i === stepIndex;
              const reachableMax = Math.max(stepIndex, maxReachableStepIndex);
              const isReachable = !loading && !restoring && !restoreError && i <= reachableMax;
              const isDone = isStepCompleted(step.key);
              const canClick = isReachable && !isCurrent;
              const Icon = step.icon;
              const isDisabled = !isReachable && !isCurrent;
              return (
                <Tooltip
                  key={step.key}
                  disabled={!isDisabled}
                  content={isDisabled ? '请先完成前置步骤' : ''}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isCurrent}
                    disabled={isDisabled}
                    onClick={() => canClick && goToStep(step.key)}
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
                </Tooltip>
              );
            })}
          </div>

          {visibleDocuments.length > 0 && (
            <span className="bm-section-meta" style={{ fontVariantNumeric: 'tabular-nums' }}>
              已关联 {visibleDocuments.length} 份招标文档
              {parseResult?.text_length ? ` · ${parseResult.text_length.toLocaleString()} 字` : ''}
            </span>
          )}
        </div>
      )}

      <div className="bm-card bm-card-pad" style={{ minWidth: 0, maxWidth: '100%' }}>
        {!restoring && !restoreError && hasUnparsedDocs && (
          <div
            className="bm-callout bm-callout-warning"
            style={{
              marginBottom: '16px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 260px' }}>
              <AlertTriangle size={16} style={{ flexShrink: 0 }} />
              <span>
                {parsedDocCount > 0 ? (
                  <>
                    当前存在 <strong>{parsedDocCount}</strong> 份已解析与 <strong>{unparsedDocCount}</strong>{' '}
                    份未解析招标文件，未解析内容尚未纳入 AI 解读，请先解析后再执行解读。
                  </>
                ) : (
                  <>
                    存在新上传未解析招标文件（共 <strong>{unparsedDocCount}</strong> 份），请先解析后再执行 AI 解读以纳入最新内容。
                  </>
                )}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
              {currentStep !== 'parse' ? (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setCurrentStep('parse');
                    setError('');
                  }}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  <FileSearch size={13} />
                  <span>前往解析文件</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void handleParse()}
                  className="bm-btn bm-btn-primary bm-btn-sm"
                >
                  <FileSearch size={13} />
                  <span>开始解析</span>
                </button>
              )}
            </div>
          </div>
        )}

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
        ) : restoreError ? (
          <div className="bm-empty" style={{ padding: '44px 24px' }}>
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '12px',
                background: 'var(--color-danger-light)',
                color: 'var(--color-danger)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                marginBottom: '12px',
              }}
            >
              <AlertCircle size={22} />
            </div>
            <div style={{ fontSize: '15px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '6px' }}>
              项目招标解读状态加载失败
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
              {restoreError}
            </p>
            <button
              type="button"
              onClick={() => void restoreProjectState(selectedProjectId)}
              className="bm-btn bm-btn-primary"
            >
              <RefreshCw size={14} />
              <span>重试加载</span>
            </button>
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
                  支持 PDF / Word / TXT，可多选上传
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
                          flexWrap: 'wrap',
                          gap: '8px 10px',
                        }}
                      >
                        <File size={15} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflowWrap: 'anywhere',
                            fontSize: '13px',
                            color: 'var(--color-text)',
                          }}
                        >
                          {f.name}
                        </span>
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
                  <div style={{ display: 'flex', gap: '10px', marginTop: '12px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => void handleUploadAndInterpret()}
                      disabled={loading || !selectedProjectId}
                      className="bm-btn bm-btn-primary bm-btn-lg"
                      style={{ flex: '2 1 240px' }}
                    >
                      {loading ? (
                        <Loader2 size={15} style={{ animation: 'spin 1s linear infinite' }} />
                      ) : (
                        <Sparkles size={15} />
                      )}
                      <span>
                        {loading ? '正在上传并解读...' : `上传并一键 AI 解读（${files.length} 个文件）`}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleUpload()}
                      disabled={loading || !selectedProjectId}
                      className="bm-btn bm-btn-secondary bm-btn-lg"
                      style={{ flex: '1 1 140px' }}
                      title="仅上传文件，稍后手动分步解析与解读"
                    >
                      <Upload size={15} />
                      <span>仅上传文件</span>
                    </button>
                  </div>
                </div>
              )}

              {visibleDocuments.length > 0 && (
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
                        已上传 {visibleDocuments.length} 个文件
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => goToStep('parse')}
                        className={`bm-btn bm-btn-sm ${
                          files.length === 0 && (hasUnparsedDocs || !hasInterpretResult)
                            ? 'bm-btn-primary'
                            : 'bm-btn-secondary'
                        }`}
                      >
                        <span>前往解析文件</span>
                        <ChevronRight size={14} />
                      </button>
                      {hasInterpretResult && (
                        <button
                          type="button"
                          onClick={() => goToStep('done')}
                          className={`bm-btn bm-btn-sm ${
                            files.length === 0 && !hasUnparsedDocs ? 'bm-btn-primary' : 'bm-btn-soft'
                          }`}
                        >
                          <CheckCircle2 size={14} />
                          <span>返回解读结果</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {visibleDocuments.map((d) => (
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
                        <FileText size={13} color="var(--color-text-secondary)" style={{ flexShrink: 0 }} />
                        <span
                          style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          title={d.file_name}
                        >
                          {d.file_name}
                        </span>
                        <span style={{ color: 'var(--color-text-muted)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                          ({formatFileSize(d.file_size)})
                        </span>
                        {d.parsed ? (
                          <span className="bm-badge bm-badge-success">已解析</span>
                        ) : (
                          <span className="bm-badge bm-badge-warning">待解析</span>
                        )}
                        {confirmDeleteDocId === d.id ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                            <button
                              type="button"
                              disabled={loading || deletingDocId === d.id}
                              onClick={() => void handleDeleteDocument(d.id)}
                              className="bm-btn bm-btn-danger bm-btn-sm"
                              style={{ height: '24px', padding: '0 8px', fontSize: '11.5px' }}
                            >
                              {deletingDocId === d.id ? '删除中...' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              disabled={deletingDocId === d.id}
                              onClick={() => setConfirmDeleteDocId(null)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                              style={{ height: '24px', padding: '0 7px', fontSize: '11.5px' }}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            aria-label={`删除 ${d.file_name}`}
                            disabled={loading || deletingDocId === d.id}
                            onClick={() => setConfirmDeleteDocId(d.id)}
                            className="bm-btn bm-btn-ghost bm-btn-icon bm-btn-sm"
                            style={{ color: 'var(--color-danger)', flexShrink: 0 }}
                            title="删除该招标文件"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )
        )}

        {!restoring && !restoreError && currentStep === 'parse' && (
          <>
            <div style={{ marginBottom: '16px' }}>
              <h4 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text)', marginBottom: '10px' }}>
                已上传文件 ({visibleDocuments.length})
              </h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {visibleDocuments.map((d) => (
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
                        flexWrap: 'wrap',
                        gap: '8px 10px',
                      }}
                    >
                      <FileText
                        size={17}
                        color={d.parsed ? 'var(--color-success)' : 'var(--color-primary)'}
                        style={{ flexShrink: 0 }}
                      />
                      <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                        <div style={{ fontSize: '13px', fontWeight: 500, color: 'var(--color-text)', overflowWrap: 'anywhere' }}>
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
                    <span className={`bm-badge ${d.parsed ? 'bm-badge-success' : 'bm-badge-warning'}`}>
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
                    {confirmDeleteDocId === d.id ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                        <button
                          type="button"
                          disabled={loading || deletingDocId === d.id}
                          onClick={() => void handleDeleteDocument(d.id)}
                          className="bm-btn bm-btn-danger bm-btn-sm"
                        >
                          {deletingDocId === d.id ? '删除中...' : '确认删除'}
                        </button>
                        <button
                          type="button"
                          disabled={deletingDocId === d.id}
                          onClick={() => setConfirmDeleteDocId(null)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteDocId(d.id)}
                        disabled={loading || deletingDocId === d.id}
                        className="bm-btn bm-btn-ghost bm-btn-sm"
                        style={{ color: 'var(--color-danger)' }}
                        title="删除该招标文件"
                      >
                        <Trash2 size={13} />
                        <span>{deletingDocId === d.id ? '删除中...' : '删除'}</span>
                      </button>
                    )}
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
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        marginTop: '8px',
                      }}
                    >
                      <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: 0, textAlign: 'left' }}>
                        {taskInfo.message || '处理中...'}
                      </p>
                      {taskInfo.taskId && (
                        <button
                          type="button"
                          onClick={() => void handleCancelTask()}
                          disabled={cancellingTask}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                          style={{ height: '26px', padding: '0 8px', fontSize: '12px', flexShrink: 0 }}
                        >
                          <StopCircle size={12} />
                          <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '10px' }}>
                  后台持续解析，切换页面不中断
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
                  <details
                    style={{
                      marginBottom: '16px',
                      background: 'var(--color-surface-subtle)',
                      borderRadius: 'var(--radius-md)',
                      padding: '10px 14px',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <summary
                      style={{
                        fontSize: '13px',
                        fontWeight: 600,
                        color: 'var(--color-text)',
                        cursor: 'pointer',
                        userSelect: 'none',
                      }}
                    >
                      查看识别到的文档章节结构（共 {parseResult.sections.length} 节）
                    </summary>
                    <div
                      style={{
                        marginTop: '10px',
                        paddingTop: '10px',
                        borderTop: '1px solid var(--color-border)',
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
                              fontWeight: 500,
                              fontSize: '11.5px',
                              marginRight: '6px',
                            }}
                          >
                            {s.level === 1 ? '一级' : s.level === 2 ? '二级' : s.level === 3 ? '三级' : `${s.level}级`}
                          </span>
                          {s.title}
                        </div>
                      ))}
                    </div>
                  </details>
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
                    className={`bm-btn ${hasUnparsedDocs ? 'bm-btn-primary' : 'bm-btn-soft'}`}
                  >
                    {hasUnparsedDocs && <FileSearch size={14} />}
                    <span>{hasUnparsedDocs ? '开始解析' : '重新解析'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => goToStep('interpret')}
                    className={`bm-btn ${
                      hasUnparsedDocs || hasInterpretResult ? 'bm-btn-secondary' : 'bm-btn-primary'
                    }`}
                  >
                    <span>前往 AI 解读</span>
                    <ChevronRight size={14} />
                  </button>
                  {hasInterpretResult && (
                    <button
                      type="button"
                      onClick={() => goToStep('done')}
                      className={`bm-btn ${hasUnparsedDocs ? 'bm-btn-secondary' : 'bm-btn-primary'}`}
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
                  文件已上传，待解析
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
                    onClick={() => void handleParseAndInterpret()}
                    className="bm-btn bm-btn-primary"
                  >
                    <Sparkles size={15} />
                    <span>一键解析并 AI 解读</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleParse}
                    className="bm-btn bm-btn-secondary"
                  >
                    <FileSearch size={15} />
                    <span>仅解析文件</span>
                  </button>
                </div>
              </div>
            )}
          </>
        )}

        {!restoring && !restoreError && currentStep === 'interpret' && (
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

            {(() => {
              const parsedDocs = visibleDocuments.filter((d) => d.parsed);
              return (
                <details
                  open={parsedDocs.length <= 2}
                  style={{
                    marginBottom: '16px',
                    padding: '10px 14px',
                    background: 'var(--color-surface-subtle)',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  <summary
                    style={{
                      fontSize: '13px',
                      fontWeight: 600,
                      color: 'var(--color-text)',
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    已解析招标文件（共 {parsedDocs.length} 份 · 点击展开/收起预览）
                  </summary>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '10px' }}>
                    {parsedDocs.map((d) => (
                      <div
                        key={d.id}
                        style={{
                          padding: '8px 12px',
                          background: 'var(--color-surface)',
                          borderRadius: 'var(--radius-md)',
                          border: '1px solid var(--color-border)',
                          display: 'flex',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: '8px 10px',
                        }}
                      >
                        <FileText size={15} color="var(--color-success)" style={{ flexShrink: 0 }} />
                        <span
                          style={{
                            flex: '1 1 180px',
                            minWidth: 0,
                            overflowWrap: 'anywhere',
                            fontSize: '13px',
                            color: 'var(--color-text)',
                          }}
                        >
                          {d.file_name}
                        </span>
                        <button
                          type="button"
                          onClick={() => handlePreviewDoc(d.id, d.file_name)}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                        >
                          <Eye size={13} />
                          <span>查看内容</span>
                        </button>
                        {confirmDeleteDocId === d.id ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                            <button
                              type="button"
                              disabled={loading || deletingDocId === d.id}
                              onClick={() => void handleDeleteDocument(d.id)}
                              className="bm-btn bm-btn-danger bm-btn-sm"
                            >
                              {deletingDocId === d.id ? '删除中...' : '确认删除'}
                            </button>
                            <button
                              type="button"
                              disabled={deletingDocId === d.id}
                              onClick={() => setConfirmDeleteDocId(null)}
                              className="bm-btn bm-btn-secondary bm-btn-sm"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteDocId(d.id)}
                            disabled={loading || deletingDocId === d.id}
                            className="bm-btn bm-btn-ghost bm-btn-sm"
                            style={{ color: 'var(--color-danger)' }}
                            title="删除该招标文件"
                          >
                            <Trash2 size={13} />
                            <span>{deletingDocId === d.id ? '删除中...' : '删除'}</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              );
            })()}

            {loading ? (
              <div className="bm-empty" style={{ padding: '36px 20px' }}>
                <Loader2
                  size={30}
                  color="var(--color-primary)"
                  style={{ animation: 'spin 1s linear infinite', marginBottom: '12px' }}
                />
                <p style={{ fontSize: '14px', fontWeight: 500, color: 'var(--color-text)', margin: 0 }}>
                  正在进行全量 AI 解读...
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
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        marginTop: '8px',
                      }}
                    >
                      <p style={{ fontSize: '12px', color: 'var(--color-text-secondary)', margin: 0, textAlign: 'left' }}>
                        {taskInfo.message || '处理中...'}
                      </p>
                      {taskInfo.taskId && (
                        <button
                          type="button"
                          onClick={() => void handleCancelTask()}
                          disabled={cancellingTask}
                          className="bm-btn bm-btn-secondary bm-btn-sm"
                          style={{ height: '26px', padding: '0 8px', fontSize: '12px', flexShrink: 0 }}
                        >
                          <StopCircle size={12} />
                          <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <p style={{ fontSize: '12px', color: 'var(--color-text-muted)', marginTop: '10px' }}>
                  预计 1-3 分钟 · {replaceInterpret ? '覆盖历史解读' : '与历史结果合并'}
                </p>
              </div>
            ) : (
              <div className="bm-empty" style={{ padding: '28px 20px' }}>
                <FileSearch size={30} color="var(--color-primary)" style={{ marginBottom: '10px' }} />
                <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '14px' }}>
                  文件已解析，可开始全量 AI 解读
                </p>
                {hasInterpretResult && (
                <Tooltip
                  content="默认与已有结果合并；更换全新招标书时勾选以清空旧数据。"
                >
                  <label
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                      fontSize: '12.5px',
                      color: 'var(--color-text-secondary)',
                      marginBottom: '18px',
                      cursor: 'pointer',
                      userSelect: 'none',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={replaceInterpret}
                      onChange={(e) => setReplaceInterpret(e.target.checked)}
                      style={{ accentColor: 'var(--color-primary)' }}
                    />
                    <span>清空上次解读记录并重新分析（更换新招标文件时勾选）</span>
                  </label>
                </Tooltip>
                )}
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
                      <span>查看解读结果</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {!restoring && !restoreError && currentStep === 'done' && renderDoneWorkbench()}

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
          <div
            className="bm-callout bm-callout-danger"
            style={{
              marginTop: '16px',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: '1 1 260px' }}>
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>
                {error}
                {isLlmConfigErrorMessage(error) && !canManageLlm
                  ? '（请联系管理员在平台设置中检查或配置 AI 模型）'
                  : ''}
              </span>
            </div>
            {isLlmConfigErrorMessage(error) && canManageLlm && (
              <button
                type="button"
                onClick={() => navigate('/settings?tab=llm')}
                className="bm-btn bm-btn-secondary bm-btn-sm"
                style={{ flexShrink: 0 }}
              >
                <Settings size={13} />
                <span>前往配置 AI 模型</span>
                <ArrowRight size={13} />
              </button>
            )}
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
            padding: isMobile ? '10px' : '20px',
          }}
          onClick={() => setPreviewDoc(null)}
        >
          <div
            className="bm-popover"
            style={{
              width: '100%',
              maxWidth: '900px',
              maxHeight: isMobile ? '88dvh' : '85vh',
              display: 'flex',
              flexDirection: 'column',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                padding: isMobile ? '12px 14px' : '14px 18px',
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
            {(() => {
              const metaEntries = formatDocMetadataEntries(previewDoc.metadata);
              if (metaEntries.length === 0) return null;
              return (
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
                  {metaEntries.map((item) => (
                    <span key={item.key} className="bm-badge bm-badge-neutral" title={`${item.label}：${item.value}`}>
                      <span className="bm-badge-text">
                        {item.label}：{item.value}
                      </span>
                    </span>
                  ))}
                </div>
              );
            })()}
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
