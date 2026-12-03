import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Upload,
  FileSearch,
  FileText,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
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
  MessageSquareText,
  SlidersHorizontal,
  RotateCcw,
  Quote,
  ListTree,
  Copy,
  Check,
  FolderTree,
} from 'lucide-react';
import api, {
  interpretApi,
  generateApi,
  llmApi,
  tasksApi,
  getApiErrorMessage,
  isLlmConfigErrorMessage,
  type BackgroundTaskResponse,
  type InterpretResult,
  type InterpretDocumentItem,
  type InterpretSectionItem,
  type DocumentStructureData,
  type FormatSpecData,
  type TenderSourceRef,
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
import {
  buildScopeInstruction,
  canUseInterpretQa,
  findPageMarkerLineIndex,
  formatDocumentStatsSummary,
  formatPageCountLabel,
  formatPageRangeLabel,
  formatSourceBadgeLabel,
  normalizeSourceRef,
  resolveDocumentStructure,
  resolveFormatSpec,
  savePendingOutlineScopeIntent,
} from '../utils/tenderStructure';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { hasPermission } from '../utils/permissions';
import StepHeader from '../components/common/StepHeader';
import Tooltip from '../components/common/Tooltip';
import { Alert, AlertAction, AlertClose, AlertDescription, AlertHeader, AlertTitle } from '@/components/ui/alert';
import { Badge, BadgeButton } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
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
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import PageContainer from '@/components/common/PageContainer';
import SectionHeader from '@/components/common/SectionHeader';
import { Progress } from '@/components/ui/progress';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn, focusRing } from '@/lib/utils';
import { toneBorderL, toneSolidBg, toneText, type CategoryTone, type Tone } from '@/lib/tone';

type Step = 'upload' | 'parse' | 'interpret' | 'done';
type ResultTab = 'key_points' | 'structure' | 'mandatory' | 'scoring_matrix' | 'risk_alert' | 'dimensions';
type TechParamLevelFilter = 'all' | 'star' | 'triangle';
type SeverityFilter = 'all' | 'critical' | 'high' | 'medium' | 'low';
type MandatoryMarkerFilter = 'all' | 'star' | 'triangle' | 'other';
type MandatorySectionFilter = 'all' | 'params' | 'disqualification' | 'qualifications' | 'commercial';

type DocInfo = InterpretDocumentItem;

interface ParseResult {
  project_id: string;
  text_length: number;
  tables_count: number;
  sections_count: number;
  sections: InterpretSectionItem[];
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

interface ArchivedAnalysisEntry {
  id: string;
  tender_version: string;
  archived_at: string;
  reason: string;
  reason_label?: string;
  feedback_summary?: string;
  focus_dimensions?: string[];
  restorable?: boolean;
  document_names?: string[];
  changed_files?: string[];
  analysis?: {
    dimensions?: Record<string, unknown> | null;
    key_points?: TenderKeyPoints | null;
    scoring_matrix?: ScoringMatrixData | null;
    risk_flags?: RiskAlertData | null;
    sections?: Array<{ title: string; level: number }> | null;
  };
  summary?: {
    dimensions_count?: number;
    scoring_rows_count?: number;
    scoring_total_score?: number;
    risks_count?: number;
    sections_count?: number;
  };
}

type AssistantDrawerTab = 'refine' | 'qa';

interface TenderQACitation {
  section_or_doc: string;
  quote: string;
  verified: boolean;
  line_start?: number | null;
  page?: number | null;
}

interface TenderQAItem {
  id: string;
  question: string;
  answer: string;
  citations: TenderQACitation[];
  not_mentioned?: boolean;
  tender_version: string;
  created_at: string;
}

interface InterpretRefineResponse {
  success?: boolean;
  stale?: boolean;
  discarded?: boolean;
  tender_version?: string;
  archived_history_id?: string | null;
  summary?: string;
  updated_dimensions?: string[];
  focus_dimensions?: string[];
  changed_sections?: string[];
  feedback?: string;
  data?: {
    dimensions?: Record<string, unknown> | null;
    key_points?: TenderKeyPoints | null;
    scoring_matrix?: ScoringMatrixData | null;
    risk_flags?: RiskAlertData | null;
  } | null;
  error?: string | null;
  warnings?: string[];
  task_id?: string;
  task_type?: string;
  status?: string;
  already_running?: boolean;
}

const REFINE_QUICK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: '细化评分表加分项',
    prompt: '请重点核查并细化评分表中的所有加分项、分值档位与佐证材料要求',
  },
  {
    label: '重新核查资格与废标红线',
    prompt: '请重新核查投标人资格门槛、实质性要求与废标红线条款，补齐遗漏项',
  },
  {
    label: '补充商务付款与质保条款',
    prompt: '请补充完善合同付款方式、质保期起算时间、工期及违约责任条款',
  },
  {
    label: '梳理业绩与人员加分要求',
    prompt: '请重点重新梳理业绩要求、项目经理及团队人员配置与加分细则',
  },
  {
    label: '排查排他与控标风险',
    prompt: '请重新排查技术参数和评分标准中的排他性、倾向性及潜在质疑澄清点',
  },
];

const REFINE_FOCUS_OPTIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'scoring', label: '评分细则' },
  { id: 'qualification', label: '资格要求' },
  { id: 'disqualification', label: '废标红线' },
  { id: 'technical', label: '技术需求' },
  { id: 'commercial', label: '商务评分' },
  { id: 'contract', label: '合同条款' },
  { id: 'risk', label: '风险提示' },
  { id: 'deposit', label: '保证金' },
  { id: 'timeline', label: '时间节点' },
  { id: 'opening', label: '开标要求' },
];

const QA_QUICK_QUESTIONS: ReadonlyArray<string> = [
  '是否接受联合体投标？',
  '质保期多长？从哪天起算？',
  '投标保证金金额、形式与缴纳截止时间？',
  '付款方式与验收节点是如何约定的？',
  '有哪些废标条款或实质性否定项？',
];

function isHistorySnapshotRestorable(
  entry: ArchivedAnalysisEntry,
  currentTenderVersion: string,
  hasDocuments: boolean,
): boolean {
  if (!hasDocuments) return false;
  if (entry.restorable === false) return false;
  if (currentTenderVersion) {
    return entry.tender_version === currentTenderVersion;
  }
  return Boolean(entry.restorable);
}

const STEP_CONFIG: Array<{ key: Step; label: string; icon: typeof Upload }> = [
  { key: 'upload', label: '上传文件', icon: Upload },
  { key: 'parse', label: '解析文件', icon: FileText },
  { key: 'interpret', label: 'AI 解读', icon: FileSearch },
  { key: 'done', label: '完成', icon: CheckCircle2 },
];

// 与上传控件 accept 保持一致；拖拽进来的文件也按此校验
const INTERPRET_UPLOAD_EXTS = ['.pdf', '.docx', '.doc', '.wps', '.txt', '.md'];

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

/**
 * 按类别区分的装饰色（色条、圆点、图标），只用于区分类别、不表达状态；类名查 lib/tone 的
 * toneSolidBg / toneText / toneBorderL（cyan、pink、slate 取自图表色令牌）。
 */
type CategoryColor = CategoryTone;

/** tone：分区卡片的色条与条数徽章；dotClass：类别筛选里的圆点（六类各不相同） */
const KP_SECTIONS = [
  { key: 'mandatory_technical', label: '技术与服务参数', shortLabel: '★/▲ 技术参数', tone: 'danger', dotClass: 'bg-destructive' },
  { key: 'qualification_redlines', label: '废标红线与资格门槛', shortLabel: '废标红线', tone: 'danger', dotClass: 'bg-chart-6' },
  { key: 'scoring_points', label: '评分细则得分点', shortLabel: '评分细则', tone: 'success', dotClass: 'bg-success' },
  { key: 'commercial_contract', label: '商务报价与合同硬指标', shortLabel: '商务合同', tone: 'warning', dotClass: 'bg-warning' },
  { key: 'submission_format', label: '签署封装与递交硬性点', shortLabel: '签署递交', tone: 'primary', dotClass: 'bg-chart-3' },
  { key: 'risk_clarification', label: '排他风险与质疑澄清点', shortLabel: '风险澄清', tone: 'warning', dotClass: 'bg-warning-strong' },
] as const satisfies ReadonlyArray<{ key: string; label: string; shortLabel: string; tone: Tone; dotClass: string }>;

type KpSectionKey = (typeof KP_SECTIONS)[number]['key'];

/** 实质性要求各板块的整行折叠按钮（左侧色条颜色由调用处给出） */
const BLOCK_TRIGGER_CLASS =
  'h-auto w-full flex-wrap justify-between gap-2 rounded-none border-0 border-l-3 border-b-border bg-card px-4 py-3 text-left whitespace-normal focus-visible:-outline-offset-2 hover:not-disabled:bg-muted/50 data-[state=open]:border-b';

/** 浅灰折叠框的整行标题按钮（展开时箭头转向下方） */
const DETAILS_TRIGGER_CLASS =
  'h-auto min-h-9 w-full justify-start px-1.5 py-1 text-left font-semibold whitespace-normal text-foreground md:min-h-7.5 hover:not-disabled:bg-muted [&[data-state=open]>svg]:rotate-90';

/** 类别筛选的胶囊按钮：白底描边，选中时主色浅底 */
const KP_CHIP_CLASS =
  'rounded-sm border border-input bg-card px-2.5 text-body shadow-xs hover:border-muted-foreground/50 hover:bg-card data-[state=on]:border-primary data-[state=on]:bg-primary-soft data-[state=on]:font-semibold data-[state=on]:text-primary';

/** tone：等级徽章；accentClass：卡片左侧色条 */
const SEVERITY_META: Record<string, { label: string; tone: Tone; accentClass: string }> = {
  critical: { label: '致命风险', tone: 'danger', accentClass: 'border-l-destructive' },
  high: { label: '高风险', tone: 'warning', accentClass: 'border-l-warning' },
  medium: { label: '中风险', tone: 'warning', accentClass: 'border-l-warning-strong' },
  low: { label: '低风险', tone: 'success', accentClass: 'border-l-success' },
};

const RISK_CATEGORY_LABELS: Record<string, string> = {
  exclusionary: '排他性条款',
  biased_scoring: '倾向性评分',
  unreasonable: '不合理要求',
  compliance: '合规性风险',
};

const SCORE_CATEGORY_COLORS: Record<string, CategoryColor> = {
  技术: 'primary',
  技术分: 'primary',
  商务: 'warning',
  商务分: 'warning',
  价格: 'success',
  价格分: 'success',
  服务: 'violet',
  服务分: 'violet',
  资信: 'cyan',
};

const FALLBACK_BAR_COLORS: CategoryColor[] = ['primary', 'success', 'warning', 'violet', 'cyan', 'pink', 'neutral'];

function getScoreCategoryColor(category: string, index: number): CategoryColor {
  const trimmed = (category || '').trim();
  if (SCORE_CATEGORY_COLORS[trimmed]) return SCORE_CATEGORY_COLORS[trimmed];
  if (trimmed.includes('技术')) return 'primary';
  if (trimmed.includes('商务') || trimmed.includes('资信') || trimmed.includes('业绩')) return 'warning';
  if (trimmed.includes('价格') || trimmed.includes('报价')) return 'success';
  if (trimmed.includes('服务') || trimmed.includes('售后')) return 'violet';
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

// 原文摘录与上方摘要去掉空白和标点后几乎逐字相同时不再重复展示，只在原文有额外信息时显示
function isNearDuplicateText(a?: string | null, b?: string | null): boolean {
  const normalize = (t?: string | null) => (t || '').replace(/[\s\p{P}\p{S}]/gu, '');
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
  if (shorter.length / longer.length < 0.8) return false;
  if (longer.includes(shorter)) return true;
  // 长度接近时按双字片段重合度判断（≥ 85% 视为同一段话）
  const bigrams = (t: string) => {
    const counts = new Map<string, number>();
    for (let i = 0; i < t.length - 1; i += 1) {
      const g = t.slice(i, i + 2);
      counts.set(g, (counts.get(g) || 0) + 1);
    }
    return counts;
  };
  const gx = bigrams(x);
  const gy = bigrams(y);
  let overlap = 0;
  gx.forEach((cnt, g) => {
    overlap += Math.min(cnt, gy.get(g) || 0);
  });
  const total = Math.max(1, x.length - 1 + (y.length - 1));
  return (2 * overlap) / total >= 0.85;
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
    source: normalizeSourceRef(sp.source),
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
    source: normalizeSourceRef(rc.source),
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
  source?: TenderSourceRef | null;
}

interface NormalizedDisqualificationClause {
  id: string;
  content: string;
  severity: string;
  isCritical: boolean;
  clause_no: string;
  consequence: string;
  source?: TenderSourceRef | null;
}

interface NormalizedHardQualification {
  id: string;
  type: string;
  content: string;
  clause_no: string;
  evidence_required: string;
  is_disqualification: boolean;
  source?: TenderSourceRef | null;
}

interface NormalizedCommercialRedline {
  id: string;
  topic: string;
  value: string;
  detail: string;
  clause_no: string;
  is_redline: boolean;
  source?: TenderSourceRef | null;
}

interface ScoringWeightEntry {
  key: string;
  label: string;
  value: string;
  pct: number;
  scoreDetail?: string;
  color: CategoryColor;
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
  const canonicalMeta: Array<[string, string, CategoryColor]> = [
    ['technical', '技术', 'success'],
    ['commercial', '商务', 'primary'],
    ['price', '价格', 'warning'],
    ['service', '服务', 'violet'],
  ];

  // 1) 优先使用深度扫描提取的 scoring_weights（忽略全 0 占位）
  if (rawWeights && typeof rawWeights === 'object' && !Array.isArray(rawWeights)) {
    const wObj = rawWeights as Record<string, unknown>;
    const tempEntries: Array<{ key: string; label: string; rawVal: unknown; num: number | null; color: CategoryColor }> = [];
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
      tempEntries.push({ key: k, label: k, rawVal: v, num, color: 'slate' });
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
    const buckets = new Map<string, { label: string; score: number; color: CategoryColor }>();
    for (const [cat, score] of rawCategoryScores) {
      let key = cat;
      let label = cat;
      let color = getScoreCategoryColor(cat, buckets.size);
      if (cat.includes('价格') || cat.includes('报价')) {
        key = 'price';
        label = '价格';
        color = 'warning';
      } else if (cat.includes('商务') || cat.includes('资信') || cat.includes('业绩') || cat.includes('资质')) {
        key = 'commercial';
        label = '商务';
        color = 'primary';
      } else if (cat.includes('技术') || cat.includes('方案') || cat.includes('实施')) {
        key = 'technical';
        label = '技术';
        color = 'success';
      } else if (cat.includes('服务') || cat.includes('售后')) {
        key = 'service';
        label = '服务';
        color = 'violet';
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
    const fallbackEntries: Array<{ key: string; label: string; rawVal: unknown; num: number | null; color: CategoryColor }> = [];
    const dimMap: Array<[string, string, string, CategoryColor]> = [
      ['technical_weight', 'technical', '技术', 'success'],
      ['business_weight', 'commercial', '商务', 'primary'],
      ['price_weight', 'price', '价格', 'warning'],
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
      source: normalizeSourceRef(item.source),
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
      source: normalizeSourceRef(item.source),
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
      source: normalizeSourceRef(item.source),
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
        source: normalizeSourceRef(item.source),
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
      source: normalizeSourceRef(mt.source),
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
      source: normalizeSourceRef(qr.source),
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
          source: normalizeSourceRef(item.source),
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
      source: normalizeSourceRef(qr.source),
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
      source: normalizeSourceRef(cc.source),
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

// 默认展开前 3 个核心板块（★/▲ 实质性技术参数、资格与废标红线、评分细则与加分项），其余折叠并展示条数徽标
const DEFAULT_COLLAPSED_KP_SECTIONS: Record<string, boolean> = {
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
  lot_no: '标段/包号',
  procurement_method: '采购方式',
  budget_amount: '预算金额',
  max_limit_price: '最高限价/控制价',
  procurement_unit: '采购人',
  agency_name: '招标代理机构',
  delivery_period: '工期/交货期/服务期',
  project_location: '实施/交货地点',
  sme_policy: '中小企业扶持政策',
  consortium_allowed: '联合体要求',
  import_allowed: '进口产品要求',
  site_survey: '现场踏勘/答疑',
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
  procurement_items: '采购标的/货物清单',
  deliverables: '交付物清单',
  team_requirements: '团队与人员要求',
  sla_and_training: '培训与售后运维SLA',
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
  performance_bond: '履约保证金',
  agency_fee: '招标代理服务费',
  opening_time: '开标时间',
  opening_location: '开标地点',
  bid_validity: '投标有效期',
  copies_and_sealing: '份数与分册装订要求',
  sample_or_demo: '样品/演示/述标要求',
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
  delivery_and_schedule: '交货/服务进度要求',
  breach_liability: '违约责任',
  warranty_period: '质保期',
  acceptance_standard: '验收标准',
  ip_and_confidentiality: '知识产权与保密条款',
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

const DIMENSION_META: Record<string, { label: string; icon: typeof BarChart3; color: CategoryColor }> = {
  project_info: { label: '项目信息', icon: BookOpen, color: 'primary' },
  buyer_info: { label: '甲方信息', icon: BookOpen, color: 'violet' },
  qualification: { label: '资格要求', icon: Shield, color: 'warning' },
  technical: { label: '技术需求', icon: FileText, color: 'success' },
  scoring: { label: '评分细则', icon: BarChart3, color: 'danger' },
  disqualification: { label: '废标红线', icon: AlertCircle, color: 'danger' },
  deposit: { label: '保证金', icon: BookOpen, color: 'violet' },
  opening: { label: '开标要求', icon: BookOpen, color: 'cyan' },
  evaluation: { label: '评标办法', icon: BarChart3, color: 'teal' },
  commercial: { label: '商务评分', icon: BarChart3, color: 'warning' },
  contract: { label: '合同条款', icon: BookOpen, color: 'neutral' },
  risk: { label: '风险提示', icon: AlertCircle, color: 'danger' },
  competition: { label: '竞争态势', icon: BarChart3, color: 'violet' },
  timeline: { label: '时间节点', icon: BookOpen, color: 'success' },
  contacts: { label: '关键联系人', icon: BookOpen, color: 'cyan' },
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
  const [documentStructure, setDocumentStructure] = useState<DocumentStructureData | null>(null);
  const [formatSpec, setFormatSpec] = useState<FormatSpecData | null>(null);
  const [analysisSections, setAnalysisSections] = useState<InterpretSectionItem[]>([]);
  const [copiedScopeKey, setCopiedScopeKey] = useState<string | null>(null);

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
    pageCount?: number | null;
    totalLength?: number;
    targetPage?: number | null;
  } | null>(null);
  const previewPreRef = useRef<HTMLPreElement | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [currentTenderVersion, setCurrentTenderVersion] = useState<string>('');
  const [analysisHistory, setAnalysisHistory] = useState<ArchivedAnalysisEntry[]>([]);
  const [viewingHistoryEntry, setViewingHistoryEntry] = useState<ArchivedAnalysisEntry | null>(null);
  const [confirmRestoreHistoryId, setConfirmRestoreHistoryId] = useState<string | null>(null);
  const [restoringHistoryId, setRestoringHistoryId] = useState<string | null>(null);

  // 双模式交互抽屉（按建议补充/重解 + 向招标文件提问）
  const [assistantDrawerOpen, setAssistantDrawerOpen] = useState(false);
  const [assistantDrawerTab, setAssistantDrawerTab] = useState<AssistantDrawerTab>('refine');
  const [refineFeedback, setRefineFeedback] = useState('');
  const [refineFocusDims, setRefineFocusDims] = useState<string[]>([]);
  const [refineLoading, setRefineLoading] = useState(false);
  const [refineError, setRefineError] = useState('');
  const [refineSummary, setRefineSummary] = useState('');
  const [refineUpdatedDims, setRefineUpdatedDims] = useState<string[]>([]);

  const [qaHistory, setQaHistory] = useState<TenderQAItem[]>([]);
  const [qaLoadingHistory, setQaLoadingHistory] = useState(false);
  const [qaInput, setQaInput] = useState('');
  const [qaAsking, setQaAsking] = useState(false);
  const [qaError, setQaError] = useState('');
  const [confirmClearQa, setConfirmClearQa] = useState(false);
  const [qaClearing, setQaClearing] = useState(false);
  const qaEndRef = useRef<HTMLDivElement | null>(null);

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
    setDocumentStructure(null);
    setFormatSpec(null);
    setAnalysisSections([]);
    setCopiedScopeKey(null);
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
    setPreviewLoadingId(null);
    setCurrentTenderVersion('');
    setAnalysisHistory([]);
    setViewingHistoryEntry(null);
    setConfirmRestoreHistoryId(null);
    setRestoringHistoryId(null);
    setAssistantDrawerOpen(false);
    setAssistantDrawerTab('refine');
    setRefineFeedback('');
    setRefineFocusDims([]);
    setRefineLoading(false);
    setRefineError('');
    setRefineSummary('');
    setRefineUpdatedDims([]);
    setQaHistory([]);
    setQaLoadingHistory(false);
    setQaInput('');
    setQaAsking(false);
    setQaError('');
    setConfirmClearQa(false);
    setQaClearing(false);
    setError('');
    setRestoreError('');
    setNotices([]);
    setTaskInfo(null);
  }, []);

  const clearCurrentAnalysisOutputs = useCallback(() => {
    setParseResult(null);
    setInterpretResult(null);
    setDimensions(null);
    setKeyPoints(null);
    setMandatoryData(null);
    setScoringMatrix(null);
    setRiskFlags(null);
    setDocumentStructure(null);
    setFormatSpec(null);
    setAnalysisSections([]);
    setCopiedScopeKey(null);
    setKpLoading(false);
    setMandatoryLoading(false);
    setMatrixLoading(false);
    setRiskLoading(false);
    setRefineLoading(false);
    setRefineError('');
    setRefineSummary('');
    setRefineUpdatedDims([]);
    setConfirmRestoreHistoryId(null);
    setTaskInfo(null);
  }, []);

  const loadAnalysisHistory = useCallback(
    async (projectId: string, expectedSeq?: number): Promise<ArchivedAnalysisEntry[]> => {
      if (!projectId) return [];
      const reqSeq = expectedSeq ?? projectSeqRef.current;
      try {
        const res = await api.get<{
          history?: ArchivedAnalysisEntry[];
          tender_version?: string;
          current_tender_version?: string;
        }>(`/interpret/history/${encodeURIComponent(projectId)}`);
        if (projectSeqRef.current !== reqSeq) return [];
        const items = Array.isArray(res.data?.history) ? res.data.history : [];
        const liveVer = String(res.data?.current_tender_version || res.data?.tender_version || '');
        if (liveVer) setCurrentTenderVersion(liveVer);
        setAnalysisHistory(items);
        return items;
      } catch {
        return [];
      }
    },
    [],
  );

  const loadQaHistory = useCallback(
    async (projectId: string, expectedSeq?: number): Promise<TenderQAItem[]> => {
      if (!projectId) return [];
      const reqSeq = expectedSeq ?? projectSeqRef.current;
      setQaLoadingHistory(true);
      try {
        const res = await api.get<{ tender_version?: string; items?: TenderQAItem[] }>(
          `/interpret/qa-history/${encodeURIComponent(projectId)}`,
        );
        if (projectSeqRef.current !== reqSeq) return [];
        const items = Array.isArray(res.data?.items) ? res.data.items : [];
        if (res.data?.tender_version) {
          setCurrentTenderVersion(String(res.data.tender_version));
        }
        setQaHistory(items);
        return items;
      } catch {
        return [];
      } finally {
        if (projectSeqRef.current === reqSeq) {
          setQaLoadingHistory(false);
        }
      }
    },
    [],
  );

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
      const rawDimsObj =
        payload.dimensions && typeof payload.dimensions === 'object' && !Array.isArray(payload.dimensions)
          ? (payload.dimensions as Record<string, unknown>)
          : null;
      const payloadRawMandatory = rawDimsObj?._mandatory_extract;
      if (
        payloadRawMandatory &&
        typeof payloadRawMandatory === 'object' &&
        !Array.isArray(payloadRawMandatory)
      ) {
        setMandatoryData(payloadRawMandatory as Record<string, unknown>);
      }
      const nextDocStructure = resolveDocumentStructure({
        documentStructure: payload.document_structure,
        rawDimensions: rawDimsObj,
        fallbackSections: Array.isArray(payload.sections) ? payload.sections : undefined,
      });
      const nextFormatSpec = resolveFormatSpec({
        formatSpec: payload.format_spec,
        rawDimensions: rawDimsObj,
      });
      if (nextDocStructure.files.length > 0) {
        setDocumentStructure(nextDocStructure);
      } else if (options.reqReplace) {
        setDocumentStructure(null);
      }
      if (nextFormatSpec) {
        setFormatSpec(nextFormatSpec);
      } else if (options.reqReplace) {
        setFormatSpec(null);
      }
      if (Array.isArray(payload.sections) && payload.sections.length > 0) {
        setAnalysisSections(payload.sections);
      } else if (options.reqReplace) {
        setAnalysisSections([]);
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
        setError(body.error || '提炼要点失败');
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
        setError(body.error || '提取评分细则表失败');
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
        setError(body.error || '深度扫描控标风险失败');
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

  const applyRefineCompletion = useCallback(
    async (reqProjectId: string, reqSeq: number, body: InterpretRefineResponse | null) => {
      if (body === null || projectSeqRef.current !== reqSeq) return;
      void useTaskStore.getState().syncTasks(reqProjectId).catch(() => undefined);
      if (body.success === false) {
        const errText = body.error || (body.stale ? '招标附件已变更，本次定向补充结果已过期' : '定向补充解读失败');
        setRefineError(errText);
        setError(errText);
        return;
      }

      const payload = body.data || {};
      const nextDimsRaw = stripInternalKeys(payload.dimensions);
      const nextDims = hasValidDimensions(nextDimsRaw) ? nextDimsRaw : null;
      const nextKp = normalizeKeyPoints(payload.key_points);
      const nextSm = normalizeScoringMatrix(payload.scoring_matrix);
      const nextRf = normalizeRiskFlags(payload.risk_flags);

      if (nextDims) setDimensions(nextDims);
      if (nextKp) setKeyPoints(nextKp);
      if (nextSm) setScoringMatrix(nextSm);
      if (nextRf) setRiskFlags(nextRf);

      setInterpretResult((prev) => ({
        ...(prev || { success: true }),
        success: true,
        data: {
          ...(prev?.data || {}),
          dimensions: nextDims ?? prev?.data?.dimensions,
          key_points: nextKp ?? prev?.data?.key_points,
          scoring_matrix: nextSm ?? prev?.data?.scoring_matrix,
          risk_flags: nextRf ?? prev?.data?.risk_flags,
        },
      }));

      if (body.tender_version) {
        setCurrentTenderVersion(String(body.tender_version));
      }
      const summaryText = body.summary || '已按修改建议完成定向补充与修正';
      setRefineSummary(summaryText);
      setRefineUpdatedDims(Array.isArray(body.updated_dimensions) ? body.updated_dimensions : []);
      setRefineFeedback('');
      setRefineError('');
      setNotices([
        `定向补充完成：${summaryText}（修改前版本已自动归档至历史记录，支持同版本一键回退）`,
        ...(Array.isArray(body.warnings) ? body.warnings : []),
      ]);
      void loadAnalysisHistory(reqProjectId, reqSeq);
      await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void useAppStore.getState().refreshProjects().catch(() => undefined);
      setCurrentStep('done');
    },
    [loadAnalysisHistory, syncPersistedAnalysisSnapshot],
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
        setError(body.error || '深度扫描废标红线失败');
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
        taskType === 'interpret_refine' ||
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
        if (taskType === 'interpret_refine') {
          setRefineLoading(true);
        } else if (taskType === 'interpret_key_points') {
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
          if (taskType === 'interpret_refine') {
            await applyRefineCompletion(projectId, reqSeq, result as InterpretRefineResponse | null);
          } else if (taskType === 'interpret_key_points') {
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
              taskType === 'interpret_refine'
                ? '按建议定向补充解读失败'
                : taskType === 'interpret_key_points'
                  ? '提炼要点失败'
                  : taskType === 'interpret_scoring_matrix'
                    ? '提取评分细则表失败'
                    : taskType === 'interpret_risk_alert'
                      ? '深度扫描控标风险失败'
                      : '深度扫描废标红线失败';
            setError(getApiErrorMessage(e, fallbackMsg));
          }
        } finally {
          if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
            if (taskType === 'interpret_refine') setRefineLoading(false);
            else if (taskType === 'interpret_key_points') setKpLoading(false);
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
      applyRefineCompletion,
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
        const data = res.data as typeof res.data & { tender_version?: string };
        if (data.tender_version) {
          setCurrentTenderVersion(String(data.tender_version));
        }
        void loadAnalysisHistory(projectId, reqSeq);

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

        const sections: InterpretSectionItem[] = Array.isArray(data.analysis?.sections)
          ? data.analysis.sections
          : [];
        const summedDocTables = restoredDocs.reduce(
          (sum, d) => sum + (typeof d.table_count === 'number' && d.table_count > 0 ? d.table_count : 0),
          0,
        );
        const metaTablesRaw = (data.parse_info?.doc_metadata as Record<string, unknown> | null | undefined)
          ?.table_count;
        const metaTables =
          typeof metaTablesRaw === 'number' && Number.isFinite(metaTablesRaw) && metaTablesRaw > 0
            ? metaTablesRaw
            : 0;
        const parsedObj: ParseResult | null = data.parse_info
          ? {
              project_id: projectId,
              text_length: data.parse_info.text_length || 0,
              tables_count: summedDocTables || metaTables,
              sections_count: data.parse_info.sections_count ?? sections.length,
              sections,
              doc_metadata: data.parse_info.doc_metadata || {},
            }
          : null;

        const rawAnalysisDims =
          data.analysis?.dimensions &&
          typeof data.analysis.dimensions === 'object' &&
          !Array.isArray(data.analysis.dimensions)
            ? (data.analysis.dimensions as Record<string, unknown>)
            : null;

        const restoredStructure = resolveDocumentStructure({
          documentStructure: data.analysis?.document_structure,
          rawDimensions: rawAnalysisDims,
          fallbackSections: sections,
          fallbackDocs: restoredDocs,
        });
        const restoredFormatSpec = resolveFormatSpec({
          formatSpec: data.analysis?.format_spec,
          rawDimensions: rawAnalysisDims,
        });
        setAnalysisSections(sections);
        setDocumentStructure(restoredStructure.files.length > 0 ? restoredStructure : null);
        setFormatSpec(restoredFormatSpec);

        // 在剥离内部键之前先提取持久化在 dimensions._mandatory_extract 中的全书深度扫描结果
        const rawMandatory = rawAnalysisDims?._mandatory_extract;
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
          void loadQaHistory(projectId, reqSeq);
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
              sections,
              document_structure: restoredStructure.files.length > 0 ? restoredStructure : null,
              format_spec: restoredFormatSpec,
            },
          });
          if (parsedObj) {
            setParseResult(parsedObj);
          }
          setActiveTab('key_points');
          setCurrentStep('done');
        } else if (data.has_parsed) {
          setQaHistory([]);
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
    [loadAnalysisHistory, loadQaHistory, resumeActiveTask],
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
      const uploadRes = await interpretApi.upload(reqProjectId, filesToUpload);
      if (projectSeqRef.current !== reqSeq) return;
      pollSessionRef.current += 1;
      setFiles([]);
      clearCurrentAnalysisOutputs();
      await loadDocuments(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void loadAnalysisHistory(reqProjectId, reqSeq);
      setQaHistory([]);
      setQaError('');
      setConfirmClearQa(false);
      void loadQaHistory(reqProjectId, reqSeq);
      const uploadMeta = (uploadRes.data || {}) as {
        replaced_count?: number;
        tender_version?: string;
        analysis_invalidated?: boolean;
        archived_history_id?: string | null;
      };
      if (uploadMeta.tender_version) {
        setCurrentTenderVersion(String(uploadMeta.tender_version));
      }
      if (uploadMeta.analysis_invalidated || uploadMeta.archived_history_id) {
        const msg =
          (uploadMeta.replaced_count || 0) > 0
            ? '已替换同名招标附件，原解读结果与评分矩阵已失效并归档至只读历史，请重新解析并解读新附件。'
            : '招标附件已变更，原解读结果与评分矩阵已失效并归档至只读历史，请重新解析并解读。';
        setNotices([msg]);
      }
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
      const delRes = await interpretApi.deleteDocument(docId);
      if (projectSeqRef.current !== reqSeq) return;
      pollSessionRef.current += 1;
      clearCurrentAnalysisOutputs();
      const nextDocs = await loadDocuments(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void loadAnalysisHistory(reqProjectId, reqSeq);
      setQaHistory([]);
      setQaError('');
      setConfirmClearQa(false);
      void loadQaHistory(reqProjectId, reqSeq);
      const delMeta = (delRes.data || {}) as {
        tender_version?: string;
        analysis_invalidated?: boolean;
        archived_history_id?: string | null;
      };
      if (delMeta.tender_version) {
        setCurrentTenderVersion(String(delMeta.tender_version));
      }
      if (delMeta.analysis_invalidated || delMeta.archived_history_id) {
        setNotices([
          '已删除招标附件，原解读结果与评分矩阵已立即失效并归档至只读历史（不再用于当前生成与评分覆盖核验）。',
        ]);
      }
      if (nextDocs.length === 0) {
        setCurrentStep('upload');
      } else if (!nextDocs.some((d) => d.parsed)) {
        setCurrentStep('parse');
      } else {
        setCurrentStep('interpret');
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
    const hasNewUpload = Boolean(options?.uploadFiles && options.uploadFiles.length > 0);
    const prevHasValidResult = hasNewUpload
      ? false
      : Boolean(interpretResult?.success) &&
        (hasValidDimensions(dimensions) || hasValidKeyPoints(keyPoints));
    const prevDimensions = hasNewUpload ? null : dimensions;
    const prevKeyPoints = hasNewUpload ? null : keyPoints;
    const prevScoringMatrix = hasNewUpload ? null : scoringMatrix;
    const prevRiskFlags = hasNewUpload ? null : riskFlags;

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
        clearCurrentAnalysisOutputs();
        await loadDocuments(reqProjectId, reqSeq);
        if (projectSeqRef.current !== reqSeq) return;
        void loadAnalysisHistory(reqProjectId, reqSeq);
        setQaHistory([]);
        void loadQaHistory(reqProjectId, reqSeq);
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
          : { progress: 0, message: '已提交提炼要点任务，正在启动...', immediate: false };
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
        setError(getApiErrorMessage(e, '提炼要点失败'));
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
          : { progress: 0, message: '已提交提取评分细则表任务，正在启动...', immediate: false };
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
        setError(getApiErrorMessage(e, '提取评分细则表失败'));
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
          : { progress: 0, message: '已提交深度扫描控标风险任务，正在启动...', immediate: false };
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
        setError(getApiErrorMessage(e, '深度扫描控标风险失败'));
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
          : { progress: 0, message: '已提交深度扫描废标红线任务，正在启动...', immediate: false };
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
        setError(getApiErrorMessage(e, '深度扫描废标红线失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setMandatoryLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const openAssistantDrawer = (tab: AssistantDrawerTab) => {
    if (!hasInterpretResult) return;
    setAssistantDrawerTab(tab);
    setAssistantDrawerOpen(true);
    setRefineError('');
    setQaError('');
    setConfirmClearQa(false);
    if (tab === 'qa' && selectedProjectId) {
      void loadQaHistory(selectedProjectId);
    } else if (tab === 'refine' && selectedProjectId) {
      void loadAnalysisHistory(selectedProjectId);
    }
  };

  const toggleRefineFocusDim = (dimId: string) => {
    setRefineFocusDims((prev) =>
      prev.includes(dimId) ? prev.filter((id) => id !== dimId) : [...prev, dimId],
    );
  };

  const handleRefineSubmit = async () => {
    const trimmed = refineFeedback.trim();
    if (!selectedProjectId || !trimmed || refineLoading) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const myRunToken = ++taskRunSeqRef.current;
    setRefineLoading(true);
    setRefineError('');
    setRefineSummary('');
    setError('');
    try {
      const res = await api.post<InterpretRefineResponse>(
        `/interpret/refine/${encodeURIComponent(reqProjectId)}`,
        {
          feedback: trimmed,
          focus_dimensions: refineFocusDims,
        },
        {
          params: { async_mode: true },
          timeout: 300000,
        },
      );
      if (projectSeqRef.current !== reqSeq) return;
      const body = res.data || {};
      if (body.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: body.task_id,
          task_type: body.task_type || 'interpret_refine',
          project_id: reqProjectId,
          status: 'running',
        });
        const snapshot = body.already_running
          ? getReconnectSnapshot(body.task_id)
          : { progress: 0.08, message: '已提交按建议定向补充任务，正在检索相关原文...', immediate: false };
        const result = (await pollTask(body.task_id, reqSeq, snapshot)) as InterpretRefineResponse | null;
        await applyRefineCompletion(reqProjectId, reqSeq, result);
        return;
      }
      await applyRefineCompletion(reqProjectId, reqSeq, body);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        const msg = getApiErrorMessage(e, '按建议定向补充解读失败');
        setRefineError(msg);
        setError(msg);
      }
    } finally {
      if (projectSeqRef.current === reqSeq && taskRunSeqRef.current === myRunToken) {
        setRefineLoading(false);
        setTaskInfo(null);
        setCancellingTask(false);
      }
    }
  };

  const handleRestoreHistory = async (entry: ArchivedAnalysisEntry) => {
    if (!selectedProjectId || restoringHistoryId) return;
    if (!isHistorySnapshotRestorable(entry, currentTenderVersion, documents.length > 0)) {
      setError('该历史快照属于旧招标附件版本，仅支持只读查阅，禁止恢复为当前解读结果。');
      return;
    }
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setRestoringHistoryId(entry.id);
    setConfirmRestoreHistoryId(null);
    setError('');
    setRefineError('');
    try {
      const res = await api.post<{
        success?: boolean;
        restored_history_id?: string;
        backup_history_id?: string | null;
        tender_version?: string;
        data?: {
          dimensions?: Record<string, unknown> | null;
          key_points?: TenderKeyPoints | null;
          scoring_matrix?: ScoringMatrixData | null;
          risk_flags?: RiskAlertData | null;
        };
      }>(
        `/interpret/history/${encodeURIComponent(reqProjectId)}/${encodeURIComponent(entry.id)}/restore`,
      );
      if (projectSeqRef.current !== reqSeq) return;
      const payload = res.data?.data || {};
      const nextDimsRaw = stripInternalKeys(payload.dimensions);
      const nextDims = hasValidDimensions(nextDimsRaw) ? nextDimsRaw : null;
      const nextKp = normalizeKeyPoints(payload.key_points);
      const nextSm = normalizeScoringMatrix(payload.scoring_matrix);
      const nextRf = normalizeRiskFlags(payload.risk_flags);

      setDimensions(nextDims);
      setKeyPoints(nextKp);
      setScoringMatrix(nextSm);
      setRiskFlags(nextRf);
      setInterpretResult({
        success: true,
        data: {
          dimensions: nextDims || undefined,
          key_points: nextKp,
          scoring_matrix: nextSm,
          risk_flags: nextRf,
        },
      });
      if (res.data?.tender_version) {
        setCurrentTenderVersion(String(res.data.tender_version));
      }
      setViewingHistoryEntry(null);
      setRefineSummary(`已回退恢复至 ${entry.archived_at} 的解读快照`);
      setRefineUpdatedDims([]);
      setNotices([
        `已恢复历史解读快照（${entry.archived_at}），恢复前的版本已自动备份至历史记录。`,
      ]);
      void loadAnalysisHistory(reqProjectId, reqSeq);
      await syncPersistedAnalysisSnapshot(reqProjectId, reqSeq);
      if (projectSeqRef.current !== reqSeq) return;
      void useAppStore.getState().refreshProjects().catch(() => undefined);
      setCurrentStep('done');
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        const msg = getApiErrorMessage(e, '恢复历史解读快照失败');
        setError(msg);
        setRefineError(msg);
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setRestoringHistoryId(null);
      }
    }
  };

  const handleAskTender = async (overrideQuestion?: string) => {
    const q = (overrideQuestion ?? qaInput).trim();
    if (!selectedProjectId || !canUseInterpretQa(hasInterpretResult, parsedDocCount) || !q || qaAsking) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setQaAsking(true);
    setQaError('');
    setConfirmClearQa(false);
    try {
      const recentHistory = qaHistory.slice(-6).map((item) => ({
        question: item.question,
        answer: item.answer,
      }));
      const res = await api.post<TenderQAItem>(
        `/interpret/ask/${encodeURIComponent(reqProjectId)}`,
        {
          question: q,
          history: recentHistory,
        },
        { timeout: 180000 },
      );
      if (projectSeqRef.current !== reqSeq) return;
      const item = res.data;
      if (item?.tender_version) {
        setCurrentTenderVersion(String(item.tender_version));
      }
      setQaHistory((prev) => [...prev, item]);
      if (overrideQuestion === undefined) {
        setQaInput('');
      }
      setTimeout(() => {
        qaEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }, 60);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        const msg = getApiErrorMessage(e, '向招标文件提问失败，请稍后重试');
        setQaError(msg);
        // 若因附件变更触发 409，自动刷新历史问答与版本状态
        const status = (e as { response?: { status?: number } })?.response?.status;
        if (status === 409) {
          void loadQaHistory(reqProjectId, reqSeq);
          void loadAnalysisHistory(reqProjectId, reqSeq);
        }
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setQaAsking(false);
      }
    }
  };

  const handleClearQaHistory = async () => {
    if (!selectedProjectId || qaClearing) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setQaClearing(true);
    setQaError('');
    try {
      await api.delete(`/interpret/qa-history/${encodeURIComponent(reqProjectId)}`);
      if (projectSeqRef.current !== reqSeq) return;
      setQaHistory([]);
      setConfirmClearQa(false);
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        setQaError(getApiErrorMessage(e, '清空问答记录失败'));
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setQaClearing(false);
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

  // 加入待上传列表：拦截不支持的格式，按文件名 + 大小去重
  const addPendingFiles = (incoming: File[]) => {
    if (incoming.length === 0) return;
    const rejected = incoming.filter(
      (f) => !INTERPRET_UPLOAD_EXTS.some((ext) => f.name.toLowerCase().endsWith(ext)),
    );
    const accepted = incoming.filter((f) => !rejected.includes(f));
    if (accepted.length > 0) {
      setFiles((prev) => {
        const seen = new Set(prev.map((f) => `${f.name}::${f.size}`));
        const next = [...prev];
        for (const f of accepted) {
          const key = `${f.name}::${f.size}`;
          if (!seen.has(key)) {
            seen.add(key);
            next.push(f);
          }
        }
        return next;
      });
    }
    setError(
      rejected.length > 0
        ? `不支持的文件格式：${rejected.map((f) => f.name).join('、')}（仅支持 PDF / Word / WPS / TXT / Markdown）`
        : '',
    );
  };

  const handlePreviewDoc = async (docId: string, docName: string, targetPage?: number | null) => {
    if (previewLoadingId) return;
    const reqSeq = projectSeqRef.current;
    setPreviewLoadingId(docId);
    try {
      const res = await interpretApi.getDocument(docId);
      if (projectSeqRef.current !== reqSeq) return;
      const data = res.data || {};
      const previewContent =
        data.content || data.parsed_content || '（文件尚未解析，请先执行解析步骤）';
      setPreviewDoc({
        name: data.file_name || docName,
        content: previewContent,
        metadata: data.doc_metadata || {},
        pageCount: data.page_count ?? null,
        totalLength: typeof data.total_length === 'number' ? data.total_length : previewContent.length,
        targetPage: targetPage ?? null,
      });
    } catch (e: unknown) {
      if (projectSeqRef.current === reqSeq) {
        setPreviewDoc({
          name: docName,
          content: `加载失败：${getApiErrorMessage(e, '无法读取文件内容')}`,
          metadata: {},
          targetPage: null,
        });
      }
    } finally {
      if (projectSeqRef.current === reqSeq) {
        setPreviewLoadingId(null);
      }
    }
  };

  useEffect(() => {
    if (!previewDoc?.targetPage || !previewPreRef.current) return;
    const el = previewPreRef.current;
    const markerIdx = findPageMarkerLineIndex(previewDoc.content, previewDoc.targetPage);
    if (markerIdx < 0) return;
    const ratio = previewDoc.content.length > 0 ? markerIdx / previewDoc.content.length : 0;
    const scrollParent = el.parentElement;
    if (scrollParent) {
      requestAnimationFrame(() => {
        scrollParent.scrollTop = Math.max(0, Math.floor(scrollParent.scrollHeight * ratio) - 24);
      });
    }
  }, [previewDoc]);

  const resolvePreviewTargetDoc = useCallback(
    (source?: TenderSourceRef | null): DocInfo | null => {
      if (!source) return null;
      if (source.doc_id) {
        const byId = visibleDocuments.find((d) => d.id === source.doc_id);
        if (byId) return byId;
      }
      if (source.file_name) {
        const exact = visibleDocuments.find((d) => d.file_name === source.file_name);
        if (exact) return exact;
        const fuzzy = visibleDocuments.find(
          (d) =>
            d.file_name.includes(source.file_name || '') ||
            (source.file_name || '').includes(d.file_name),
        );
        if (fuzzy) return fuzzy;
      }
      if (visibleDocuments.length === 1 && source.page) {
        return visibleDocuments[0];
      }
      return null;
    },
    [visibleDocuments],
  );

  const handleJumpToOutlineWithScope = (instruction: string) => {
    if (!selectedProjectId || !instruction.trim()) return;
    savePendingOutlineScopeIntent(selectedProjectId, instruction);
    navigate(`/generate?tab=outline&outlineFeedback=${encodeURIComponent(instruction)}`);
  };

  const handleCopyScopeInstruction = async (scopeKey: string, instruction: string) => {
    if (!instruction.trim()) return;
    try {
      await navigator.clipboard.writeText(instruction);
      setCopiedScopeKey(scopeKey);
      setTimeout(() => {
        setCopiedScopeKey((prev) => (prev === scopeKey ? null : prev));
      }, 2000);
    } catch {
      // 剪贴板不可用时静默忽略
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

  const effectiveDocumentStructure = useMemo(
    () =>
      resolveDocumentStructure({
        documentStructure,
        fallbackSections: analysisSections.length > 0 ? analysisSections : parseResult?.sections || [],
        fallbackDocs: visibleDocuments,
      }),
    [documentStructure, analysisSections, parseResult?.sections, visibleDocuments],
  );

  const effectiveFormatSpec = useMemo(() => formatSpec, [formatSpec]);

  const structureBadgeCount = useMemo(() => {
    const secCount = effectiveDocumentStructure.total_sections || 0;
    const attCount = effectiveFormatSpec?.required_attachments?.length || 0;
    const chapCount = effectiveFormatSpec?.required_chapters?.length || 0;
    if (secCount > 0) return secCount;
    if (attCount > 0) return attCount;
    if (chapCount > 0) return chapCount;
    return effectiveDocumentStructure.files.length;
  }, [effectiveDocumentStructure, effectiveFormatSpec]);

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
          matchesSearch(kw, [item.content, item.clause_no, item.consequence, item.severity]),
        )
      : [];

    const hard_qualifications = showQuals
      ? effectiveMandatory.hard_qualifications.filter((item) =>
          matchesSearch(kw, [item.type, item.content, item.clause_no, item.evidence_required]),
        )
      : [];

    const commercial_redlines = showComm
      ? effectiveMandatory.commercial_redlines.filter((item) =>
          matchesSearch(kw, [item.topic, item.value, item.detail, item.clause_no]),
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
      return matchesSearch(kw, [item.clause_no, item.topic, item.value, item.detail]);
    });

    const submission_format = keyPoints.submission_format.filter((item) => {
      if (kpEvidenceOnly) return false;
      return matchesSearch(kw, [
        item.clause_no,
        item.topic,
        item.requirement,
        item.deadline_or_location,
      ]);
    });

    const risk_clarification = keyPoints.risk_clarification.filter((item) => {
      if (kpEvidenceOnly) return false;
      return matchesSearch(kw, [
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

  // 结果总览徽标计数：与各标签页同源（effective* 数据），避免重新提取或深度扫描后头部与标签页数字对不上
  const overviewCounts = useMemo(() => {
    const riskList = effectiveRiskData?.risks || [];
    return {
      mandatory: effectiveMandatory
        ? {
            star: effectiveMandatory.starCount,
            triangle: effectiveMandatory.triangleCount,
            disqualification: effectiveMandatory.disqualification_clauses.length,
          }
        : null,
      scoring: effectiveScoringMatrix
        ? { count: effectiveScoringMatrix.rows.length, total: effectiveScoringMatrix.total_score || 0 }
        : null,
      risk: effectiveRiskData
        ? {
            severe:
              (effectiveRiskData.by_severity?.critical || 0) + (effectiveRiskData.by_severity?.high || 0),
            total: riskList.length,
          }
        : null,
    };
  }, [effectiveMandatory, effectiveScoringMatrix, effectiveRiskData]);

  const renderValue = (value: unknown): React.ReactNode => {
    if (value === null || value === undefined) {
      return <span className="text-muted-foreground italic">未提及</span>;
    }
    if (typeof value === 'string') {
      return <span>{value}</span>;
    }
    if (typeof value === 'number') {
      return <span className="tabular-nums">{value}</span>;
    }
    if (typeof value === 'boolean') {
      return <span>{value ? '是' : '否'}</span>;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return <span className="text-muted-foreground italic">无</span>;
      }
      if (typeof value[0] === 'string') {
        return (
          <ul className="m-0 pl-5 leading-relaxed">
            {value.map((item, i) => (
              <li key={i}>{String(item)}</li>
            ))}
          </ul>
        );
      }
      return (
        <div className="flex flex-col gap-1.5">
          {value.map((item, i) => (
            <div
              className="rounded-sm border bg-muted/50 px-3 py-2 text-xs leading-normal"
              key={i}
            >
              {typeof item === 'object' && item !== null ? (
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {Object.entries(item as Record<string, unknown>)
                    .filter(([k]) => !k.startsWith('_'))
                    .map(([k, v]) => (
                    <span key={k}>
                      <strong className="font-semibold text-muted-foreground">
                        {FIELD_LABELS[k] || k}：
                      </strong>
                      {v === null || v === undefined ? (
                        <span className="text-muted-foreground">-</span>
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
    <Table bordered={false} className="leading-relaxed">
      <TableBody>
        {Object.entries(fields)
          .filter(([k]) => !k.startsWith('_'))
          .map(([key, value]) => (
            <TableRow key={key}>
              <TableCell className="w-26 px-2.5 py-2 align-top leading-relaxed font-medium whitespace-normal text-muted-foreground md:w-34 md:px-3.5 md:py-2.5 md:whitespace-nowrap">
                {formatDimensionFieldLabel(key)}
              </TableCell>
              <TableCell className="px-2.5 py-2 align-top leading-relaxed break-words text-foreground md:px-3.5 md:py-2.5">
                {renderValue(value)}
              </TableCell>
            </TableRow>
          ))}
      </TableBody>
    </Table>
  );

  const renderSourceBadge = (source?: TenderSourceRef | null) => {
    const normalized = normalizeSourceRef(source);
    const label = formatSourceBadgeLabel(normalized);
    if (!label || !normalized) return null;
    const targetDoc = resolvePreviewTargetDoc(normalized);
    if (targetDoc) {
      return (
        <Tooltip
          content={
            normalized.page
              ? `点击预览《${targetDoc.file_name}》并定位至第 ${normalized.page} 页`
              : `点击预览《${targetDoc.file_name}》原文`
          }
        >
          <BadgeButton
            variant="neutral"
            type="button"
            disabled={previewLoadingId !== null}
            onClick={() => void handlePreviewDoc(targetDoc.id, targetDoc.file_name, normalized.page)}
            className="max-w-full border-primary/25 bg-primary-soft/50 text-2xs font-medium text-primary hover:bg-primary-soft tabular-nums"
          >
            <FileText className="size-3 shrink-0" />
            <span className="truncate">{label}</span>
          </BadgeButton>
        </Tooltip>
      );
    }
    return (
      <Badge
        variant="neutral"
        className="max-w-full text-2xs font-normal text-muted-foreground tabular-nums"
        title={label}
      >
        <FileText className="size-3 shrink-0" />
        <span className="truncate">{label}</span>
      </Badge>
    );
  };

  const renderStructureTab = () => {
    const filesList = effectiveDocumentStructure.files || [];
    const totalFiles = effectiveDocumentStructure.total_files || filesList.length;
    const totalPages = effectiveDocumentStructure.total_pages || 0;
    const totalSections = effectiveDocumentStructure.total_sections || 0;
    const volumes = effectiveFormatSpec?.volumes || [];
    const requiredChapters = effectiveFormatSpec?.required_chapters || [];
    const requiredAttachments = effectiveFormatSpec?.required_attachments || [];
    const formatTree = effectiveFormatSpec?.format_tree || [];

    if (filesList.length === 0 && !effectiveFormatSpec) {
      return (
        <Empty className="rounded-md border border-dashed border-input bg-muted/50 px-6 py-12">
          <EmptyHeader>
            <EmptyMedia>
              <FolderTree className="size-8 text-muted-foreground/70" />
            </EmptyMedia>
            <EmptyTitle>暂未识别到文档目录与格式结构</EmptyTitle>
            <EmptyDescription>
              重新解析并执行全量 AI 解读后，将展示各招标文件的章节目录树、起止页码及投标文件格式组成清单。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }

    return (
      <div className="flex flex-col gap-4">
        {/* 顶部全景汇总条 */}
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-4 py-3 text-xs">
          <Badge variant="primary" className="tabular-nums">
            <FileText className="size-3" />
            <span>招标文件 {totalFiles} 份</span>
          </Badge>
          {totalPages > 0 && (
            <Badge variant="neutral" className="tabular-nums">
              <span>累计 {totalPages} 页</span>
            </Badge>
          )}
          <Badge variant="neutral" className="tabular-nums">
            <ListTree className="size-3" />
            <span>目录章节 {totalSections} 节</span>
          </Badge>
          {effectiveFormatSpec ? (
            <Badge variant={effectiveFormatSpec.has_strict_format ? 'warning' : 'success'}>
              {effectiveFormatSpec.has_strict_format
                ? `明确投标格式要求（${requiredAttachments.length} 份标准表单）`
                : `已识别参考格式（${requiredChapters.length + requiredAttachments.length} 项）`}
            </Badge>
          ) : (
            <Badge variant="neutral">未声明固定投标表单目录</Badge>
          )}
          <span className="ml-auto text-muted-foreground">
            点击任意章节页码可预览原文，或一键带入大纲生成页按该页码范围提取标题
          </span>
        </div>

        {/* 区块一：各上传招标文件的章节目录树与起止页码 */}
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <ListTree className="size-4 text-primary" />
            <h4 className="m-0 text-sm font-semibold text-foreground">
              招标文件章节目录与页码导航
            </h4>
          </div>

          {filesList.length === 0 ? (
            <Alert variant="info">
              <AlertCircle />
              <AlertDescription>暂未提取到章节目录节点，可先尝试重新解析招标文件。</AlertDescription>
            </Alert>
          ) : (
            filesList.map((fileItem, fIdx) => {
              const fileStats = formatDocumentStatsSummary({
                page_count: fileItem.page_count,
                page_estimated: fileItem.page_estimated,
                char_count: fileItem.char_count,
                table_count: fileItem.table_count,
                section_count: fileItem.sections?.length || 0,
              });
              const matchedDoc =
                visibleDocuments.find((d) => d.id === fileItem.doc_id) ||
                visibleDocuments.find((d) => d.file_name === fileItem.file_name) ||
                null;
              const fileScopeInstruction = buildScopeInstruction({
                fileName: fileItem.file_name,
                pageStart: fileItem.page_count ? 1 : null,
                pageEnd: fileItem.page_count || null,
                intent: 'outline_titles',
              });
              const fileCopyKey = `file-${fileItem.doc_id}-${fIdx}`;

              return (
                <Card key={`${fileItem.doc_id}-${fIdx}`} className="gap-0 overflow-hidden py-0 md:py-0">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-4 py-3">
                    <div className="flex min-w-0 flex-[1_1_220px] flex-wrap items-center gap-2">
                      <FileText className="size-4 shrink-0 text-primary" />
                      <span className="truncate text-sm font-semibold text-foreground" title={fileItem.file_name}>
                        {fileItem.file_name}
                      </span>
                      {fileStats.map((stat) => (
                        <Badge key={stat} variant="neutral" className="text-2xs tabular-nums">
                          {stat}
                        </Badge>
                      ))}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {matchedDoc && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          disabled={previewLoadingId !== null}
                          onClick={() => void handlePreviewDoc(matchedDoc.id, matchedDoc.file_name)}
                          className="h-7 px-2.5 text-xs"
                        >
                          {previewLoadingId === matchedDoc.id ? (
                            <Spinner className="size-3" aria-hidden="true" />
                          ) : (
                            <Eye className="size-3.5" />
                          )}
                          <span>预览原文</span>
                        </Button>
                      )}
                      {fileScopeInstruction && (
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => void handleCopyScopeInstruction(fileCopyKey, fileScopeInstruction)}
                          className="h-7 px-2 text-xs"
                        >
                          {copiedScopeKey === fileCopyKey ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
                          <span>{copiedScopeKey === fileCopyKey ? '已复制' : '复制指令'}</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="divide-y divide-border/60">
                    {fileItem.sections && fileItem.sections.length > 0 ? (
                      fileItem.sections.map((sec, sIdx) => {
                        const pageRange = formatPageRangeLabel(sec.page_start, sec.page_end);
                        const secFileName = sec.file_name || fileItem.file_name;
                        const secInstruction = buildScopeInstruction({
                          fileName: secFileName,
                          pageStart: sec.page_start,
                          pageEnd: sec.page_end,
                          sectionTitle: sec.title,
                          intent: 'outline_titles',
                        });
                        const secCopyKey = `sec-${fileItem.doc_id}-${sIdx}`;
                        const indentPx = Math.max(0, Math.min((sec.level || 1) - 1, 4)) * 18;
                        return (
                          <div
                            key={sec.id || `${sec.title}-${sIdx}`}
                            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm hover:bg-muted/30"
                          >
                            <div
                              className="flex min-w-0 flex-[1_1_240px] items-center gap-2"
                              style={{ paddingLeft: `${indentPx}px` }}
                            >
                              <Badge variant="neutral" className="shrink-0 px-1.5 py-0 text-2xs">
                                {sec.level === 1
                                  ? '一级'
                                  : sec.level === 2
                                    ? '二级'
                                    : sec.level === 3
                                      ? '三级'
                                      : `${sec.level}级`}
                              </Badge>
                              <span
                                className={cn(
                                  'min-w-0 break-words',
                                  sec.level <= 1 ? 'font-semibold text-foreground' : 'text-body',
                                )}
                              >
                                {sec.title}
                              </span>
                            </div>
                            <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
                              {pageRange && (
                                matchedDoc ? (
                                  <Tooltip content={`预览并定位至《${matchedDoc.file_name}》${pageRange}`}>
                                    <BadgeButton
                                      variant="primary"
                                      type="button"
                                      disabled={previewLoadingId !== null}
                                      onClick={() =>
                                        void handlePreviewDoc(
                                          matchedDoc.id,
                                          matchedDoc.file_name,
                                          sec.page_start ?? sec.page_end,
                                        )
                                      }
                                      className="font-mono text-2xs tabular-nums"
                                    >
                                      {pageRange}
                                    </BadgeButton>
                                  </Tooltip>
                                ) : (
                                  <Badge variant="primary" className="font-mono text-2xs tabular-nums">
                                    {pageRange}
                                  </Badge>
                                )
                              )}
                              {secInstruction && (
                                <>
                                  <Tooltip content={`携带「${secInstruction}」前往投标生成页`}>
                                    <Button
                                      variant="soft"
                                      size="sm"
                                      type="button"
                                      onClick={() => handleJumpToOutlineWithScope(secInstruction)}
                                      className="h-6.5 px-2 text-2xs"
                                    >
                                      <Sparkles className="size-3" />
                                      <span>以此范围去生成大纲</span>
                                    </Button>
                                  </Tooltip>
                                  <Tooltip content={`复制指令：${secInstruction}`}>
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      type="button"
                                      onClick={() => void handleCopyScopeInstruction(secCopyKey, secInstruction)}
                                      className="h-6.5 px-2 text-2xs"
                                    >
                                      {copiedScopeKey === secCopyKey ? (
                                        <Check className="size-3 text-success" />
                                      ) : (
                                        <Copy className="size-3" />
                                      )}
                                      <span>{copiedScopeKey === secCopyKey ? '已复制' : '复制指令'}</span>
                                    </Button>
                                  </Tooltip>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="px-4 py-4 text-xs text-muted-foreground">
                        该文件暂未识别到层级章节标题，可直接预览原文或在生成页手动指定页码范围引用。
                      </div>
                    )}
                  </div>
                </Card>
              );
            })
          )}
        </div>

        {/* 区块二：《投标文件格式与组成清单》（format_spec） */}
        <Card className="gap-0 overflow-hidden py-0 md:py-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-l-3 border-l-primary bg-card px-4 py-3">
            <div className="flex items-center gap-2">
              <BookOpen className="size-4 text-primary" />
              <span className="text-base font-semibold text-foreground">
                投标文件格式与组成清单
              </span>
              {effectiveFormatSpec?.has_strict_format && (
                <Badge variant="warning">招标文件规定格式</Badge>
              )}
            </div>
            {requiredAttachments.length > 0 && (
              <Badge variant="neutral" className="tabular-nums">
                标准表单 / 附件 {requiredAttachments.length} 项
              </Badge>
            )}
          </div>

          <div className="space-y-4 p-4">
            {!effectiveFormatSpec ? (
              <div className="text-sm text-muted-foreground">
                招标文件未提取到固定的投标分册或标准附件范本，生成大纲时将结合评分细则与通用标书结构自动编排，也可在上方点击任意目录页码范围定制大纲。
              </div>
            ) : (
              <>
                {volumes.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-muted-foreground">分册结构要求</div>
                    <div className="flex flex-wrap gap-1.5">
                      {volumes.map((vol, i) => (
                        <Badge key={`${vol}-${i}`} variant="primary">
                          {vol}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}

                {requiredChapters.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-muted-foreground">
                      投标文件必备组成章节（{requiredChapters.length} 项）
                    </div>
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-2">
                      {requiredChapters.map((chap, i) => (
                        <div
                          key={`${chap}-${i}`}
                          className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-foreground"
                        >
                          <span className="font-mono text-muted-foreground tabular-nums">
                            {String(i + 1).padStart(2, '0')}
                          </span>
                          <span className="min-w-0 break-words">{chap}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {requiredAttachments.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-muted-foreground">
                      标准表单与附件清单（{requiredAttachments.length} 份）
                    </div>
                    <Table stackOnMobile containerClassName="max-w-full overflow-x-auto">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-28">表单编号</TableHead>
                          <TableHead>表单 / 附件名称</TableHead>
                          <TableHead className="w-40">所属分册</TableHead>
                          <TableHead className="w-28">章节类型</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {requiredAttachments.map((att, idx) => (
                          <TableRow key={`${att.code}-${att.full_title}-${idx}`}>
                            <TableCell className="font-mono text-xs text-muted-foreground">
                              {att.code || `#${idx + 1}`}
                            </TableCell>
                            <TableCell className="text-sm font-medium text-foreground">
                              {att.full_title || att.name}
                            </TableCell>
                            <TableCell className="text-xs text-body">
                              {att.volume || '-'}
                            </TableCell>
                            <TableCell>
                              {att.chapter_type ? (
                                <Badge variant="neutral" className="text-2xs">
                                  {att.chapter_type}
                                </Badge>
                              ) : (
                                <span className="text-xs text-muted-foreground">-</span>
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}

                {volumes.length === 0 &&
                  requiredChapters.length === 0 &&
                  requiredAttachments.length === 0 &&
                  formatTree.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-semibold text-muted-foreground">
                        识别到的格式结构节点（{formatTree.length} 项）
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {formatTree.map((node, idx) => (
                          <div
                            key={idx}
                            className="rounded-md border bg-muted/35 px-3 py-2 text-xs text-foreground"
                          >
                            {String(node.full_title || node.title || node.name || `格式节点 ${idx + 1}`)}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
              </>
            )}
          </div>
        </Card>
      </div>
    );
  };

  const renderDimensionsTab = () => {
    if (!dimensions || Object.keys(dimensions).length === 0) {
      return (
        <Empty className="rounded-md border border-dashed border-input bg-muted/50">
          <EmptyHeader>
            <EmptyMedia>
              <BookOpen className="size-8 text-muted-foreground/70" />
            </EmptyMedia>
            <EmptyTitle>暂无项目基础信息</EmptyTitle>
            <EmptyDescription>
              完成招标解读后将自动整理项目概况、时间节点、保证金与开标要求等基础台账。
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      );
    }

    const orderedKeys = [
      ...DIMENSION_ORDER.filter((k) => !k.startsWith('_') && k in dimensions),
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
      const meta = DIMENSION_META[key] || { label: key, icon: FileText, color: 'neutral' as CategoryColor };
      const Icon = meta.icon;
      const hasError = !!(
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        'error' in (value as Record<string, unknown>)
      );
      const hasData = isValidDimensionEntry(value);

      return (
        <Card
          key={key}
          className={cn('gap-0 overflow-hidden py-0 md:py-0', hasError && 'border-destructive-border')}
        >
          <div
            className={cn(
              'flex items-center gap-2 border-b border-l-3 bg-card px-3.5 py-3',
              hasError ? 'border-l-destructive' : toneBorderL[meta.color],
            )}
          >
            <Icon className={cn('size-4', hasError ? 'text-destructive' : toneText[meta.color])} />
            <span className="text-base font-semibold text-foreground">
              {meta.label}
            </span>
            {!hasData && !hasError && (
              <Badge variant="neutral" className="ml-auto">
                暂无数据
              </Badge>
            )}
            {hasError && (
              <Badge variant="danger" className="ml-auto">
                解读失败
              </Badge>
            )}
          </div>
          <div className="px-0 py-1">
            {hasError ? (
              <div
                className="px-3.5 py-3 text-sm leading-relaxed text-destructive"
              >
                {String((value as Record<string, unknown>).error)}
              </div>
            ) : hasData ? (
              renderDimensionFields(value as Record<string, unknown>)
            ) : (
              <div
                className="px-4 py-5 text-center text-sm text-muted-foreground"
              >
                文件中未提取到相关信息
              </div>
            )}
          </div>
        </Card>
      );
    };

    return (
      <div className="flex flex-col gap-3.5">
        <div
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,340px),1fr))] gap-3.5"
        >
          {displayPrimaryKeys.map((key) => renderDimCard(key))}
        </div>

        {secondaryKeys.length > 0 && (
          <Collapsible className="rounded-lg border bg-muted/50 px-2 py-1.5 shadow-xs">
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-auto max-w-full justify-start min-h-7.5 py-1.5 text-left font-semibold whitespace-normal [&[data-state=open]>svg]:rotate-90"
              >
                <ChevronRight className="transition-transform" />
                <span>展开其余 {secondaryKeys.length} 项维度（未提及项或已在专项标签页展示）</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,340px),1fr))] gap-3.5 px-1.5 pt-2 pb-1.5">
                {secondaryKeys.map((key) => renderDimCard(key))}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    );
  };

  const renderSectionCard = (
    key: KpSectionKey,
    title: string,
    count: number,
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
    const sectionTone = KP_SECTIONS.find((sec) => sec.key === key)?.tone ?? 'neutral';

    return (
      <Collapsible key={key} asChild open={!isCollapsed} onOpenChange={() => toggleSection(key)}>
      <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
      <section id={`kp-sec-${key}`}>
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-l-3 bg-card px-3 py-1.5 md:px-4 md:py-2',
            toneBorderL[sectionTone],
            !isCollapsed && 'border-b',
          )}
        >
          {/* 标题按钮占满右侧筛选区之外的整行，点标题行任意空白处都能展开 / 收起 */}
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="-ml-2 h-auto min-h-9 grow flex-wrap justify-start gap-2 px-2 py-1 text-left whitespace-normal md:min-h-7.5 hover:not-disabled:bg-muted/50"
            >
              {isCollapsed ? (
                <ChevronRight className="size-4 text-muted-foreground" />
              ) : (
                <ChevronDown className="size-4 text-muted-foreground" />
              )}
              {icon}
              <span className="text-base font-semibold text-foreground">{title}</span>
              <Badge variant={sectionTone} className="tabular-nums">
                {count} 条
              </Badge>
            </Button>
          </CollapsibleTrigger>
          {extraHeader && <div className="flex flex-wrap gap-1.5">{extraHeader}</div>}
        </div>
        <CollapsibleContent>
          <div>
            {count === 0 ? (
              <div
                className="px-4 py-6 text-center text-sm text-muted-foreground"
              >
                {hasKeywordOrSubFilter ? '当前筛选条件下暂无匹配条款' : '招标文件中未识别到此类具体条款'}
              </div>
            ) : (
              body
            )}
          </div>
        </CollapsibleContent>
      </section>
      </Card>
      </Collapsible>
    );
  };

  const renderKeyPointsTab = () => {
    if (!keyPoints) {
      return (
        <Empty size="lg" className="gap-5 border border-dashed border-input bg-muted/50 px-6 py-12">
          <EmptyHeader className="max-w-130">
            <EmptyMedia variant="icon" tone="primary" className="mb-1.5 size-12 border border-primary-border">
              <Sparkles className="size-6" />
            </EmptyMedia>
            <EmptyTitle className="text-lg font-bold">尚未生成 6 大类重点清单</EmptyTitle>
            <EmptyDescription>
              提取 ★/▲ 技术参数、资格红线、评分细则、商务合同、签署递交要求与风险点。
            </EmptyDescription>
          </EmptyHeader>
          <Button
            variant="primary"
            size="lg"
            type="button"
            onClick={handleExtractKeyPoints}
            disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
          >
            {kpLoading ? (
              <Spinner className="size-4" aria-hidden="true" />
            ) : (
              <Sparkles />
            )}
            <span>{kpLoading ? '正在提炼要点...' : '提炼要点'}</span>
          </Button>
        </Empty>
      );
    }

    const isFiltered =
      searchQuery.trim() !== '' ||
      kpCategoryFilter !== 'all' ||
      kpEvidenceOnly ||
      kpTechLevelFilter !== 'all';

    return (
      <div className="flex flex-col gap-3.5">
        {/* 清爽单维度工具栏：关键词搜索 + 唯一 6 大类筛选（已去除重复标签） */}
        <div
          className="rounded-lg border bg-muted/50 px-3.5 py-3"
        >
          <div className="flex flex-wrap items-center gap-2.5 md:gap-2 mb-2.5 justify-between">
            <InputGroup size="sm" className="min-w-0 flex-[1_1_100%] bg-card max-md:w-full md:min-w-55 md:flex-[1_1_320px]">
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜条款号、设备模块、参数指标、所需证明材料或风险内容..."
              />
              {searchQuery && (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setSearchQuery('')}>
                    <X />
                  </InputGroupButton>
                </InputGroupAddon>
              )}
            </InputGroup>

            {/* 手机端排成两列等宽网格；按钮为奇数个时最后一个占满整行，不会剩下单个按钮孤零零占半行 */}
            <div className="flex flex-wrap items-center gap-1.5 max-md:grid max-md:w-full max-md:grid-cols-2 max-md:[&>*]:w-full max-md:[&>*:last-child:nth-child(odd)]:col-span-2">
              <Tooltip
                content="仅筛选要求附检测报告、资质证书、授权函或业绩合同的条款。"
              >
                <Button
                  variant={kpEvidenceOnly ? 'soft' : 'secondary'}
                  size="sm"
                  type="button"
                  className="max-md:w-full"
                  onClick={() => setKpEvidenceOnly((prev) => !prev)}
                >
                  <FileCheck />
                  <span>仅看需交证明材料</span>
                </Button>
              </Tooltip>

              {isFiltered && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className="max-md:w-full"
                  onClick={() => {
                    setSearchQuery('');
                    setKpCategoryFilter('all');
                    setKpEvidenceOnly(false);
                    setKpTechLevelFilter('all');
                  }}
                >
                  重置筛选
                </Button>
              )}

              {kpCategoryFilter === 'all' && (() => {
                const anyCollapsed = KP_SECTIONS.some((sec) => Boolean(collapsedSections[sec.key]));
                return (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    className="max-md:w-full"
                    onClick={() => setAllSectionsCollapsed(!anyCollapsed)}
                  >
                    {anyCollapsed ? '展开全部类别' : '收起全部类别'}
                  </Button>
                );
              })()}

              <Tooltip content="保留项目基础信息，仅重新提炼核心要点清单。">
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  className="max-md:w-full"
                  onClick={handleExtractKeyPoints}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                >
                  {kpLoading ? (
                    <Spinner className="size-3.5" aria-hidden="true" />
                  ) : (
                    <RefreshCw />
                  )}
                  <span>{kpLoading ? '正在提炼要点...' : '重新提炼要点'}</span>
                </Button>
              </Tooltip>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 border-t border-t-border pt-2.5"
          >
            {/* 手机端整行横向滚动，桌面端换行 */}
            <div className="flex min-w-0 items-center gap-1.5 no-scrollbar max-md:w-full max-md:overflow-x-auto md:flex-wrap">
              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                按类别筛选：
              </span>
              <ToggleGroup
                type="single"
                size="sm"
                rovingFocus={false}
                aria-label="按 6 大类筛选"
                value={kpCategoryFilter}
                // 再次点击已选中的类别时 Radix 给出空值：回到“全部 6 类”
                onValueChange={(next) => setKpCategoryFilter((next || 'all') as KpSectionKey | 'all')}
                className="gap-1.5 max-md:flex-nowrap md:flex-wrap"
              >
                <ToggleGroupItem value="all" className={KP_CHIP_CLASS}>
                  <span>全部 6 类</span>
                  <span className="font-semibold tabular-nums">{filteredKeyPoints.baseMatches}</span>
                </ToggleGroupItem>
                {KP_SECTIONS.map((sec) => {
                  const cnt = kpSectionCounts[sec.key];
                  const active = kpCategoryFilter === sec.key;
                  return (
                    <ToggleGroupItem
                      key={sec.key}
                      value={sec.key}
                      className={cn(KP_CHIP_CLASS, !active && cnt === 0 && 'opacity-60')}
                    >
                      <span className={cn('size-1.5 shrink-0 rounded-full', sec.dotClass)} />
                      <span>{sec.shortLabel}</span>
                      <span className={cn('font-semibold tabular-nums', active ? 'text-primary' : 'text-muted-foreground')}>
                        {cnt}
                      </span>
                    </ToggleGroupItem>
                  );
                })}
              </ToggleGroup>
            </div>

            {isFiltered && (
              <span className="text-xs text-muted-foreground">
                当前显示 <strong className="text-foreground">{filteredKeyPoints.totalMatches}</strong> 条
              </span>
            )}
          </div>
        </div>

        {/* 搜索/筛选零命中提示 */}
        {isFiltered && filteredKeyPoints.totalMatches === 0 && (
          <Empty className="gap-3.5 rounded-md border border-dashed border-input bg-muted/50">
            <EmptyHeader>
              <EmptyMedia>
                <Search className="size-7 text-muted-foreground/70" />
              </EmptyMedia>
              <EmptyTitle>未匹配到符合条件的要点条目</EmptyTitle>
              <EmptyDescription>当前筛选无结果（共 {keyPoints.summary.total_points} 条）。</EmptyDescription>
            </EmptyHeader>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => {
                setSearchQuery('');
                setKpCategoryFilter('all');
                setKpEvidenceOnly(false);
                setKpTechLevelFilter('all');
              }}
            >
              重置筛选条件
            </Button>
          </Empty>
        )}

        {/* 1. ★/▲ 技术与服务具体参数 */}
        {renderSectionCard(
          'mandatory_technical',
          '一、★/▲ 技术与服务具体参数',
          filteredKeyPoints.mandatory_technical.length,
          <Star className="size-4 text-destructive" />,
          <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
            <TableHeader>
              <TableRow>
                <TableHead className="w-37.5">条款号 / 级别</TableHead>
                <TableHead className="w-37.5">所属模块</TableHead>
                <TableHead>具体参数与指标要求</TableHead>
                <TableHead className="w-55">所需检测报告 / 佐证材料</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredKeyPoints.mandatory_technical.map((item, idx) => {
                const isStar = item.level === 'star' || item.marker?.includes('★');
                const isTriangle = !isStar && (item.level === 'triangle' || item.marker?.includes('▲'));
                return (
                  <TableRow key={item.id || idx}>
                    <TableCell className="align-top">
                      <div className="flex flex-col items-start gap-1.5">
                        <Tooltip
                          content={
                            isStar
                              ? '一票否决项，负偏离或漏交证明材料将直接废标。'
                              : isTriangle
                                ? '重要扣分项，负偏离将扣除较高技术分。'
                                : '常规技术要求，建议逐条响应。'
                          }
                        >
                          <Badge variant={isStar ? 'danger' : isTriangle ? 'warning' : 'neutral'}>
                            {isStar ? '★ 强制' : isTriangle ? '▲ 重要' : '一般参数'}
                          </Badge>
                        </Tooltip>
                        {item.clause_no && (
                          <span
                              className="font-mono text-xs text-muted-foreground"
                          >
                            {item.clause_no}
                          </span>
                        )}
                        {renderSourceBadge(item.source)}
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <span
                          className="text-xs leading-normal font-medium text-body"
                      >
                        {item.module || '通用技术要求'}
                      </span>
                    </TableCell>
                    <TableCell
                        className="align-top text-sm leading-relaxed text-foreground"
                    >
                      <div>{item.requirement}</div>
                      {item.source_quote &&
                        item.source_quote.trim() &&
                        !isNearDuplicateText(item.source_quote, item.requirement) && (
                          <div
                              className="mt-1.5 border-l-2 border-l-input pl-2 text-xs leading-normal text-muted-foreground"
                          >
                            原文：{item.source_quote}
                          </div>
                        )}
                    </TableCell>
                    <TableCell className="align-top">
                      {item.evidence_required && item.evidence_required.trim() ? (
                        <div
                            className="inline-flex items-start gap-1.5 text-xs leading-normal text-body"
                        >
                          <FileCheck
                              className="mt-1 size-3.5 shrink-0 text-primary"
                          />
                          <span>{item.evidence_required}</span>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">无特殊证明要求</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>,
          keyPoints.mandatory_technical.length > 0 ? (
            <ToggleGroup
              type="single"
              variant="segmented"
              size="sm"
              rovingFocus={false}
              aria-label="技术参数级别过滤"
              value={kpTechLevelFilter}
              onValueChange={(next) => {
                if (next) setKpTechLevelFilter(next as TechParamLevelFilter);
              }}
            >
              {(
                [
                  { key: 'all' as TechParamLevelFilter, label: '全部' },
                  {
                    key: 'star' as TechParamLevelFilter,
                    label: `★ 强制 (${
                      keyPoints.mandatory_technical.filter(
                        (it) => it.level === 'star' || Boolean(it.marker?.includes('★')),
                      ).length
                    })`,
                  },
                  {
                    key: 'triangle' as TechParamLevelFilter,
                    label: `▲ 重要 (${
                      keyPoints.mandatory_technical.filter(
                        (it) =>
                          it.level !== 'star' &&
                          !it.marker?.includes('★') &&
                          (it.level === 'triangle' || Boolean(it.marker?.includes('▲'))),
                      ).length
                    })`,
                  },
                ]
              ).map((lv) => (
                <ToggleGroupItem key={lv.key} value={lv.key}>
                  {lv.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : undefined,
        )}

        {/* 2. 废标红线与资格门槛 */}
        {renderSectionCard(
          'qualification_redlines',
          '二、废标红线与资格门槛',
          filteredKeyPoints.qualification_redlines.length,
          <ShieldAlert className="size-4 text-destructive" />,
          <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
            <TableHeader>
              <TableRow>
                <TableHead className="w-42.5">类别 / 红线标识</TableHead>
                <TableHead>资格门槛与红线要求</TableHead>
                <TableHead className="w-55">须提供证书 / 业绩 / 佐证</TableHead>
                <TableHead className="w-41.25">不满足后果</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredKeyPoints.qualification_redlines.map((item, idx) => (
                <TableRow key={item.id || idx}>
                  <TableCell
                    className={cn(
                      'border-l-3 align-top',
                      item.is_disqualification ? 'border-l-destructive' : 'border-l-transparent',
                    )}
                  >
                    <div className="flex flex-col items-start gap-1.5">
                      <Badge
                          variant="neutral"
                        className="h-auto rounded-sm px-2 py-1 leading-snug whitespace-normal text-body"
                      >
                        {item.category || '资格要求'}
                      </Badge>
                      {item.is_disqualification && (
                        <Badge variant="danger">
                          <AlertCircle />
                          <span>废标红线</span>
                        </Badge>
                      )}
                      {item.clause_no && (
                        <span
                            className="font-mono text-xs text-muted-foreground"
                        >
                          {item.clause_no}
                        </span>
                      )}
                      {renderSourceBadge(item.source)}
                    </div>
                  </TableCell>
                  <TableCell
                      className="align-top text-sm leading-relaxed text-foreground"
                  >
                    {item.requirement}
                  </TableCell>
                  <TableCell className="align-top">
                    {item.evidence_required && item.evidence_required.trim() ? (
                      <div
                          className="inline-flex items-start gap-1.5 rounded-sm border border-l-[2.5px] border-l-warning bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                      >
                        <FileCheck
                            className="mt-0.5 size-3.5 shrink-0 text-warning"
                        />
                        <span>{item.evidence_required}</span>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                  <TableCell className="align-top">
                    <span
                        className={cn('text-xs leading-normal', item.is_disqualification ? 'font-semibold text-destructive' : 'font-normal text-muted-foreground')}
                    >
                      {item.consequence || (item.is_disqualification ? '资格审查不通过 / 废标' : '影响评审')}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>,
        )}

        {/* 3. 评分细则得分点拆解 */}
        {renderSectionCard(
          'scoring_points',
          '三、评分细则得分点拆解',
          filteredKeyPoints.scoring_points.length,
          <Award className="size-4 text-success" />,
          <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
            <TableHeader>
              <TableRow>
                <TableHead className="w-32.5">类别 / 条款</TableHead>
                <TableHead className="w-42.5">评分项名称</TableHead>
                <TableHead className="w-21.5 text-center">分值</TableHead>
                <TableHead>拿满分具体评判标准</TableHead>
                <TableHead className="w-62.5">拿分要点 / 证明材料与建议章节</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredKeyPoints.scoring_points.map((item, idx) => {
                const catColor = getScoreCategoryColor(item.category, idx);
                return (
                  <TableRow key={item.id || idx}>
                    <TableCell className="align-top">
                      <div className="flex flex-col items-start gap-1.5">
                        <Badge variant="neutral" className="text-body">
                          <span className={cn('size-1.5 shrink-0 rounded-full', toneSolidBg[catColor])} />
                          <span>{item.category || '评分项'}</span>
                        </Badge>
                        {item.clause_no && (
                          <span
                              className="font-mono text-xs text-muted-foreground"
                          >
                            {item.clause_no}
                          </span>
                        )}
                        {renderSourceBadge(item.source)}
                      </div>
                    </TableCell>
                    <TableCell
                        className="align-top text-sm leading-normal font-semibold text-foreground"
                    >
                      {item.item}
                    </TableCell>
                    <TableCell className="text-center align-top">
                      <Badge
                          variant="success"
                        className="font-bold tabular-nums"
                      >
                        {formatScore(Number(item.score) || 0)} 分
                      </Badge>
                    </TableCell>
                    <TableCell
                        className="align-top text-sm leading-relaxed text-body"
                    >
                      {item.full_score_criteria || '-'}
                    </TableCell>
                    <TableCell className="align-top">
                      <div className="flex flex-col gap-1.5">
                        {item.evidence_or_focus && item.evidence_or_focus.trim() && (
                          <div
                              className="rounded-sm border border-l-[2.5px] border-l-success bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                          >
                            {item.evidence_or_focus}
                          </div>
                        )}
                        {item.suggested_section && item.suggested_section.trim() && (
                          <Badge
                              variant="primary"
                            className="h-auto self-start rounded-sm px-2 py-1 leading-snug whitespace-normal"
                          >
                            <BookOpen className="shrink-0" />
                            <span>建议章节：{item.suggested_section}</span>
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>,
          scoringCategoryTotals.length > 0 ? (
            <>
              {scoringCategoryTotals.map(([cat, total], idx) => (
                <Badge
                  variant="neutral"
                  key={cat}
                  className="text-body tabular-nums"
                >
                  <span
                    className={cn('size-1.5 shrink-0 rounded-full', toneSolidBg[getScoreCategoryColor(cat, idx)])}
                  />
                  <span>
                    {cat} {formatScore(total)}分
                  </span>
                </Badge>
              ))}
              <Badge
                variant="success"
                className="font-bold tabular-nums"
              >
                合计 {formatScore(keyPoints.summary.total_score)} 分
              </Badge>
            </>
          ) : undefined,
        )}

        {/* 4. 商务报价与合同硬指标 */}
        {renderSectionCard(
          'commercial_contract',
          '四、商务报价与合同硬指标',
          filteredKeyPoints.commercial_contract.length,
          <Briefcase className="size-4 text-warning" />,
          <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
            <TableHeader>
              <TableRow>
                <TableHead className="w-29">条款号</TableHead>
                <TableHead className="w-48.75">商务 / 合同指标</TableHead>
                <TableHead className="w-55">核心数值 / 结论</TableHead>
                <TableHead>具体规则说明</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredKeyPoints.commercial_contract.map((item, idx) => (
                <TableRow key={item.id || idx}>
                  <TableCell
                    className={cn(
                      'border-l-3 align-top font-mono text-xs text-muted-foreground',
                      item.is_redline ? 'border-l-destructive' : 'border-l-transparent',
                    )}
                  >
                    <div className="flex flex-col items-start gap-1">
                      <span>{item.clause_no || '-'}</span>
                      {renderSourceBadge(item.source)}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-foreground">
                        {item.topic}
                      </span>
                      {item.is_redline && <Badge variant="danger">红线硬指标</Badge>}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    <Badge
                        variant={item.is_redline ? 'danger' : 'primary'}
                      className="h-auto rounded-sm px-2.5 py-1 leading-normal font-semibold whitespace-normal"
                    >
                      {item.value || '-'}
                    </Badge>
                  </TableCell>
                  <TableCell
                      className="align-top text-sm leading-relaxed text-body"
                  >
                    {item.detail || '-'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>,
        )}

        {/* 5. 签署封装与递交硬性点 */}
        {renderSectionCard(
          'submission_format',
          '五、签署封装与递交硬性点',
          filteredKeyPoints.submission_format.length,
          <Send className="size-4 text-primary" />,
          <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
            <TableHeader>
              <TableRow>
                <TableHead className="w-29">条款号</TableHead>
                <TableHead className="w-45">硬性事项</TableHead>
                <TableHead>具体操作要求</TableHead>
                <TableHead className="w-57.5">时间节点 / 地点</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredKeyPoints.submission_format.map((item, idx) => (
                <TableRow key={item.id || idx}>
                  <TableCell
                      className="align-top font-mono text-xs text-muted-foreground"
                  >
                    <div className="flex flex-col items-start gap-1">
                      <span>{item.clause_no || '-'}</span>
                      {renderSourceBadge(item.source)}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    <Badge
                        variant="primary"
                      className="h-auto rounded-sm px-2.5 py-1 leading-snug whitespace-normal"
                    >
                      {item.topic}
                    </Badge>
                  </TableCell>
                  <TableCell
                      className="align-top text-sm leading-relaxed text-foreground"
                  >
                    {item.requirement}
                  </TableCell>
                  <TableCell className="align-top">
                    {item.deadline_or_location && item.deadline_or_location.trim() ? (
                      <div
                          className="inline-flex items-start gap-1.5 rounded-sm border border-l-[2.5px] border-l-primary bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                      >
                        <Clock className="mt-0.5 size-3.5 shrink-0 text-primary" />
                        <span>{item.deadline_or_location}</span>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">-</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>,
        )}

        {/* 6. 排他倾向风险与质疑澄清点 */}
        {renderSectionCard(
          'risk_clarification',
          '六、排他倾向风险与质疑澄清点',
          filteredKeyPoints.risk_clarification.length,
          <Flag className="size-4 text-warning" />,
          <div className="flex flex-col gap-3 px-4 py-3.5">
            {filteredKeyPoints.risk_clarification.map((item, idx) => {
              const sev = SEVERITY_META[item.severity] || SEVERITY_META.medium;
              return (
                <div
                  className={cn('rounded-md border border-l-3 bg-card px-4 py-3.5', sev.accentClass)}
                  key={item.id || idx}
                >
                  <div
                    className="mb-2 flex flex-wrap items-center gap-2"
                  >
                    <Badge variant={sev.tone}>{sev.label}</Badge>
                    <Badge variant="neutral" className="text-body">
                      {item.category || '风险条款'}
                    </Badge>
                    {item.clause_no && (
                      <span
                        className="font-mono text-xs text-muted-foreground"
                      >
                        条款：{item.clause_no}
                      </span>
                    )}
                    {renderSourceBadge(item.source)}
                  </div>

                  {item.clause_content && (
                    <div
                      className="mb-2 rounded-r-sm border-l-3 border-l-input bg-muted/50 px-3 py-2 text-xs leading-relaxed text-body"
                    >
                      <strong className="text-muted-foreground">问题条款原文：</strong>
                      {item.clause_content}
                    </div>
                  )}

                  {item.analysis && (
                    <div
                      className={cn('text-sm leading-relaxed text-foreground', item.action_suggestion ? 'mb-2' : 'mb-0')}
                    >
                      <strong className="text-muted-foreground">倾向性与风险分析：</strong>
                      {item.analysis}
                    </div>
                  )}

                  {item.action_suggestion && (
                    <Alert variant="success" size="sm" className="leading-relaxed">
                      <AlertDescription>
                        <strong>建议澄清 / 应对动作：</strong>
                        {item.action_suggestion}
                      </AlertDescription>
                    </Alert>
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
      <div className="flex flex-col gap-3.5">
        {!view ? (
          <Empty size="lg" className="gap-5 border border-dashed border-input bg-muted/50 px-6 py-12">
            <EmptyHeader className="max-w-130">
              <EmptyMedia>
                <Shield className="size-8 text-muted-foreground/70" />
              </EmptyMedia>
              <EmptyTitle>暂未提取到实质性要求与红线数据</EmptyTitle>
              <EmptyDescription>
                执行全书逐行检索与 AI 复核，提取强制技术参数、废标红线与资格商务底线。
              </EmptyDescription>
            </EmptyHeader>
            <Button
              variant="primary"
              type="button"
              onClick={handleExtractMandatory}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
            >
              {mandatoryLoading ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <Sparkles />
              )}
              <span>{mandatoryLoading ? '正在深度扫描废标红线...' : '深度扫描废标红线'}</span>
            </Button>
          </Empty>
        ) : (
          <>
            {/* 单层清爽搜索与板块筛选工具条 */}
            <div
              className="rounded-lg border bg-muted/50 px-3.5 py-3"
            >
              <div className="flex flex-wrap items-center gap-2.5 md:gap-2 justify-between">
                <InputGroup size="sm" className="min-w-0 flex-[1_1_100%] bg-card max-md:w-full md:min-w-50 md:flex-[1_1_260px]">
                  <InputGroupAddon>
                    <Search />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="text"
                    value={mandatorySearch}
                    onChange={(e) => setMandatorySearch(e.target.value)}
                    placeholder="搜条款号、★/▲ 参数要求、废标条款、资格门槛或商务限额..."
                  />
                  {mandatorySearch && (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setMandatorySearch('')}>
                        <X />
                      </InputGroupButton>
                    </InputGroupAddon>
                  )}
                </InputGroup>

                <div
                  className="flex max-w-full min-w-0 flex-wrap items-center gap-2"
                >
                  <ToggleGroup
                    type="single"
                    variant="segmented"
                    size="sm"
                    rovingFocus={false}
                    aria-label="按板块筛选"
                    value={mandatorySectionFilter}
                    onValueChange={(next) => {
                      if (next) setMandatorySectionFilter(next as MandatorySectionFilter);
                    }}
                  >
                    {(
                      [
                        { key: 'all', label: '全部', count: view.totalCount },
                        { key: 'params', label: '★/▲ 参数', count: view.mandatory_params.length },
                        { key: 'disqualification', label: '废标红线', count: view.disqualification_clauses.length },
                        { key: 'qualifications', label: '硬性资格', count: view.hard_qualifications.length },
                        { key: 'commercial', label: '商务底线', count: view.commercial_redlines.length },
                      ] as Array<{ key: MandatorySectionFilter; label: string; count: number }>
                    ).map((opt) => (
                      <ToggleGroupItem key={opt.key} value={opt.key}>
                        <span>{opt.label}</span>
                        <TabsCount>{opt.count}</TabsCount>
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>

                  {isFiltered && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setMandatorySearch('');
                        setMandatoryMarkerFilter('all');
                        setMandatorySectionFilter('all');
                      }}
                    >
                      重置 ({filteredMandatory.totalMatches})
                    </Button>
                  )}

                  <Tooltip
                    content="逐段检索招标书全文中的 ★/▲、废标及无效标表述并复核，避免遗漏隐藏红线。"
                  >
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={handleExtractMandatory}
                      disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                    >
                      {mandatoryLoading ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Shield />
                      )}
                      <span>{mandatoryLoading ? '正在深度扫描废标红线...' : '深度扫描废标红线'}</span>
                    </Button>
                  </Tooltip>
                </div>
              </div>
            </div>

            {/* 筛选零命中提示 */}
            {isFiltered && filteredMandatory.totalMatches === 0 && (
              <Empty className="gap-3.5 rounded-md border border-dashed border-input bg-muted/50">
                <EmptyHeader>
                  <EmptyMedia>
                    <Search className="size-7 text-muted-foreground/70" />
                  </EmptyMedia>
                  <EmptyTitle>未匹配到符合条件的实质性要求条目</EmptyTitle>
                  <EmptyDescription>当前筛选无结果（共 {view.totalCount} 项）。</EmptyDescription>
                </EmptyHeader>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => {
                    setMandatorySearch('');
                    setMandatoryMarkerFilter('all');
                    setMandatorySectionFilter('all');
                  }}
                >
                  重置筛选条件
                </Button>
              </Empty>
            )}

            {/* 板块 1: ★/▲ 强制与重要参数表 */}
            {showParamsSection && (() => {
              const forceOpen = mandatorySectionFilter === 'params' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.params);
              return (
              <Collapsible
                asChild
                open={!isCollapsed}
                onOpenChange={(open) => setCollapsedMandatoryBlocks((prev) => ({ ...prev, params: !open }))}
              >
              <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
              <section>
                <div
                  className={cn(
                    'flex flex-wrap items-center justify-between gap-2 border-l-3 border-l-destructive bg-card px-4 py-2',
                    !isCollapsed && 'border-b',
                  )}
                >
                  <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    className="-ml-2 h-auto min-h-9 grow flex-wrap justify-start gap-2 px-2 py-1 text-left whitespace-normal md:min-h-7.5 hover:not-disabled:bg-muted/50"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="size-4 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="size-4 text-muted-foreground" />
                    )}
                    <Star className="size-4 text-destructive" />
                    <span className="text-base font-semibold text-foreground">
                      1. ★/▲ 强制与重要参数表
                    </span>
                    <Badge variant="danger" className="tabular-nums">
                      {filteredMandatory.mandatory_params.length} 项
                    </Badge>
                  </Button>
                  </CollapsibleTrigger>
                  {!isCollapsed && view.mandatory_params.length > 0 && (
                    <ToggleGroup
                      type="single"
                      variant="segmented"
                      size="sm"
                      rovingFocus={false}
                      aria-label="按参数级别筛选"
                      value={mandatoryMarkerFilter}
                      onValueChange={(next) => {
                        if (next) setMandatoryMarkerFilter(next as MandatoryMarkerFilter);
                      }}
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
                      ).map((opt) => (
                        <ToggleGroupItem key={opt.key} value={opt.key}>
                          {opt.label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  )}
                </div>

                <CollapsibleContent>
                <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-27">级别标记</TableHead>
                      <TableHead className="w-34">模块分类</TableHead>
                      <TableHead>具体参数要求</TableHead>
                      <TableHead className="w-56.25">条款来源与所需佐证</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredMandatory.mandatory_params.map((item, idx) => {
                      const leftAccent =
                        item.kind === 'star'
                          ? 'border-l-destructive'
                          : item.kind === 'triangle'
                            ? 'border-l-warning'
                            : 'border-l-transparent';
                      return (
                        <TableRow key={`${item.id}-${idx}`}>
                          <TableCell className={cn('border-l-3 align-top', leftAccent)}>
                            {item.kind === 'star' ? (
                              <Badge variant="danger">★ 强制</Badge>
                            ) : item.kind === 'triangle' ? (
                              <Badge variant="warning">▲ 重要</Badge>
                            ) : (
                              <Badge variant="neutral">{item.marker || '实质性'}</Badge>
                            )}
                          </TableCell>
                          <TableCell className="align-top">
                            <Badge
                                variant="neutral"
                              className="h-auto rounded-sm px-2 py-1 leading-snug whitespace-normal text-body"
                            >
                              {item.module}
                            </Badge>
                          </TableCell>
                          <TableCell
                              className="align-top text-sm leading-relaxed text-foreground"
                          >
                            <div>{item.content}</div>
                            {item.source_quote?.trim() && !isNearDuplicateText(item.source_quote, item.content) && (
                              <div
                                className="mt-2 rounded-r-sm border-l-3 border-l-input bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-muted-foreground"
                              >
                                原文摘录：{item.source_quote}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="align-top">
                            <div className="flex flex-col items-start gap-1.5">
                              {item.clause_no ? (
                                <span
                                    className="font-mono text-xs text-muted-foreground"
                                >
                                  条款：{item.clause_no}
                                </span>
                              ) : null}
                              {renderSourceBadge(item.source)}
                              {item.evidence_required ? (
                                <div
                                    className="inline-flex items-start gap-1.5 rounded-sm border border-l-[2.5px] border-l-warning bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                                >
                                  <FileCheck
                                      className="mt-0.5 size-3.5 shrink-0 text-warning"
                                  />
                                  <span>{item.evidence_required}</span>
                                </div>
                              ) : !item.clause_no && !item.source ? (
                                <span className="text-xs text-muted-foreground">-</span>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                </CollapsibleContent>
              </section>
              </Card>
              </Collapsible>
              );
            })()}

            {/* 板块 2: 废标红线条款清单 */}
            {showDisqSection && (() => {
              const forceOpen = mandatorySectionFilter === 'disqualification' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.disqualification);
              return (
              <Collapsible
                asChild
                open={!isCollapsed}
                onOpenChange={(open) => setCollapsedMandatoryBlocks((prev) => ({ ...prev, disqualification: !open }))}
              >
              <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
              <section>
                <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" className={cn(BLOCK_TRIGGER_CLASS, 'border-l-destructive')}>
                  <div className="flex items-center gap-2">
                    {isCollapsed ? (
                      <ChevronRight className="size-4 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="size-4 text-muted-foreground" />
                    )}
                    <ShieldAlert className="size-4 text-destructive" />
                    <span className="text-base font-semibold text-foreground">
                      2. 废标红线条款清单
                    </span>
                    <Badge variant="danger" className="tabular-nums">
                      {filteredMandatory.disqualification_clauses.length} 条
                    </Badge>
                  </div>
                  <span className="text-xs font-normal text-muted-foreground">
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </Button>
                </CollapsibleTrigger>

                <CollapsibleContent>
                <div className="flex flex-col gap-2.5 px-4 py-3.5">
                  {filteredMandatory.disqualification_clauses.map((item, idx) => (
                    <div
                      className={cn(
                        'rounded-md border border-l-3 bg-card px-3.5 py-3 text-sm',
                        item.isCritical ? 'border-l-destructive' : 'border-l-warning',
                      )}
                      key={`${item.id}-${idx}`}
                    >
                      <div
                        className="mb-1.5 flex flex-wrap items-center gap-2"
                      >
                        <Badge variant={item.isCritical ? 'danger' : 'warning'}>
                          {item.isCritical ? '致命废标' : '警告风险'}
                        </Badge>
                        {item.clause_no && (
                          <Badge variant="neutral" className="font-mono">
                            条款：{item.clause_no}
                          </Badge>
                        )}
                        {renderSourceBadge(item.source)}
                      </div>
                      <div className="leading-relaxed text-foreground">{item.content}</div>
                      {item.consequence && (
                        <div
                          className="mt-1.5 flex items-center gap-1.5 text-xs font-medium text-destructive"
                        >
                          <AlertCircle className="size-3.5 shrink-0" />
                          <span>不满足后果：{item.consequence}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                </CollapsibleContent>
              </section>
              </Card>
              </Collapsible>
              );
            })()}

            {/* 板块 3: 硬性资格要求卡片网格 */}
            {showQualsSection && (() => {
              const forceOpen = mandatorySectionFilter === 'qualifications' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.qualifications);
              return (
              <Collapsible
                asChild
                open={!isCollapsed}
                onOpenChange={(open) => setCollapsedMandatoryBlocks((prev) => ({ ...prev, qualifications: !open }))}
              >
              <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
              <section>
                <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" className={cn(BLOCK_TRIGGER_CLASS, 'border-l-primary')}>
                  <div className="flex items-center gap-2">
                    {isCollapsed ? (
                      <ChevronRight className="size-4 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="size-4 text-muted-foreground" />
                    )}
                    <FileCheck className="size-4 text-primary" />
                    <span className="text-base font-semibold text-foreground">
                      3. 硬性资格要求清单
                    </span>
                    <Badge variant="primary" className="tabular-nums">
                      {filteredMandatory.hard_qualifications.length} 项
                    </Badge>
                  </div>
                  <span className="text-xs font-normal text-muted-foreground">
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </Button>
                </CollapsibleTrigger>

                <CollapsibleContent>
                <div
                  className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3 p-3 md:px-4 md:py-3.5"
                >
                  {filteredMandatory.hard_qualifications.map((item, idx) => (
                    <div
                      className={cn(
                        'flex flex-col gap-2 rounded-md border border-l-3 bg-card p-3.5 text-sm',
                        item.is_disqualification ? 'border-l-destructive' : 'border-l-primary',
                      )}
                      key={`${item.id}-${idx}`}
                    >
                      <div
                        className="flex flex-wrap items-center justify-between gap-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="primary">{item.type}</Badge>
                          {item.is_disqualification && <Badge variant="danger">废标红线</Badge>}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {item.clause_no && (
                            <span
                              className="font-mono text-xs text-muted-foreground"
                            >
                              {item.clause_no}
                            </span>
                          )}
                          {renderSourceBadge(item.source)}
                        </div>
                      </div>
                      <div className="leading-relaxed text-foreground">{item.content}</div>
                      {item.evidence_required && (
                        <div
                          className="mt-auto flex items-start gap-1.5 rounded-sm border border-l-[2.5px] border-l-primary bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body"
                        >
                          <FileCheck
                            className="mt-0.5 size-3.5 shrink-0 text-primary"
                          />
                          <span>佐证材料：{item.evidence_required}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                </CollapsibleContent>
              </section>
              </Card>
              </Collapsible>
              );
            })()}

            {/* 板块 4: 商务与合同硬红线表格 */}
            {showCommSection && (() => {
              const forceOpen = mandatorySectionFilter === 'commercial' || Boolean(mandatorySearch.trim());
              const isCollapsed = !forceOpen && Boolean(collapsedMandatoryBlocks.commercial);
              return (
              <Collapsible
                asChild
                open={!isCollapsed}
                onOpenChange={(open) => setCollapsedMandatoryBlocks((prev) => ({ ...prev, commercial: !open }))}
              >
              <Card asChild className="gap-0 overflow-hidden py-0 md:py-0">
              <section>
                <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" className={cn(BLOCK_TRIGGER_CLASS, 'border-l-warning')}>
                  <div className="flex items-center gap-2">
                    {isCollapsed ? (
                      <ChevronRight className="size-4 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="size-4 text-muted-foreground" />
                    )}
                    <Briefcase className="size-4 text-warning" />
                    <span className="text-base font-semibold text-foreground">
                      4. 商务与合同硬红线
                    </span>
                    <Badge variant="warning" className="tabular-nums">
                      {filteredMandatory.commercial_redlines.length} 项
                    </Badge>
                  </div>
                  <span className="text-xs font-normal text-muted-foreground">
                    {isCollapsed ? '展开查看' : '收起'}
                  </span>
                </Button>
                </CollapsibleTrigger>

                <CollapsibleContent>
                <Table stackOnMobile containerClassName="max-w-full overflow-x-auto rounded-none border-0">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-29">条款号</TableHead>
                      <TableHead className="w-46.25">商务主题</TableHead>
                      <TableHead className="w-55">核心指标 / 限额</TableHead>
                      <TableHead>具体规则说明</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredMandatory.commercial_redlines.map((item, idx) => (
                      <TableRow key={`${item.id}-${idx}`}>
                        <TableCell
                          className={cn(
                            'border-l-3 align-top font-mono text-xs text-muted-foreground',
                            item.is_redline ? 'border-l-destructive' : 'border-l-transparent',
                          )}
                        >
                          <div className="flex flex-col items-start gap-1">
                            <span>{item.clause_no || '-'}</span>
                            {renderSourceBadge(item.source)}
                          </div>
                        </TableCell>
                        <TableCell className="align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-semibold text-foreground">
                              {item.topic}
                            </span>
                            {item.is_redline && <Badge variant="danger">红线</Badge>}
                          </div>
                        </TableCell>
                        <TableCell className="align-top">
                          <Badge
                              variant={item.is_redline ? 'danger' : 'primary'}
                            className="h-auto rounded-sm px-2.5 py-1 leading-normal font-semibold whitespace-normal"
                          >
                            {item.value}
                          </Badge>
                        </TableCell>
                        <TableCell
                            className="align-top text-sm leading-relaxed text-body"
                        >
                          {item.detail || '-'}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                </CollapsibleContent>
              </section>
              </Card>
              </Collapsible>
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
        {!matrix ? (
          <Empty size="lg" className="gap-4 border border-dashed border-input bg-muted/50 px-6 py-12">
            <EmptyHeader>
              <EmptyMedia>
                <Award className="size-8 text-muted-foreground/70" />
              </EmptyMedia>
              <EmptyTitle>暂未提取到评分细则表</EmptyTitle>
              <EmptyDescription>从评标办法章节提取分值构成与逐项满分标准。</EmptyDescription>
            </EmptyHeader>
            <Button
              variant="primary"
              type="button"
              onClick={handleBuildScoringMatrix}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
            >
              {matrixLoading ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <Sparkles />
              )}
              <span>{matrixLoading ? '正在提取评分细则表...' : '提取评分细则表'}</span>
            </Button>
          </Empty>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2.5 md:gap-2 mb-3 justify-end">
              <Tooltip
                content="重新精读评标办法章节，核准各项分值、满分条件与建议应答章节。"
              >
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={handleBuildScoringMatrix}
                  disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                >
                  {matrixLoading ? (
                    <Spinner className="size-3.5" aria-hidden="true" />
                  ) : (
                    <RefreshCw />
                  )}
                  <span>{matrixLoading ? '正在提取评分细则表...' : '重新提取评分细则表'}</span>
                </Button>
              </Tooltip>
            </div>

            {/* 分值构成条 */}
            {categoryEntries.length > 0 && (
              <Card size="sm" className="mb-4 gap-0 px-3.5 data-[size=sm]:gap-0 md:px-4.5">
                <div
                  className="mb-2.5 text-xs font-semibold text-muted-foreground"
                >
                  分值构成
                </div>
                <div
                  className="mb-2.5 flex h-2.5 overflow-hidden rounded-full bg-muted"
                >
                  {categoryEntries.map(([cat, score], idx) => {
                    const pct = Math.max(2, (Number(score) / totalForBar) * 100);
                    return (
                      <Tooltip
                        key={cat}
                        content={`${cat}: ${formatScore(Number(score))}分 (${Math.round((Number(score) / totalForBar) * 100)}%)`}
                        wrapperClassName={cn('h-full transition-[width] duration-300', toneSolidBg[getScoreCategoryColor(cat, idx)])}
                        wrapperStyle={{ width: `${pct}%` }}
                      >
                        <span className="block size-full" />
                      </Tooltip>
                    );
                  })}
                </div>
                <div className="flex flex-wrap gap-x-5 gap-y-2">
                  {categoryEntries.map(([cat, score], idx) => {
                    const color = getScoreCategoryColor(cat, idx);
                    const pct = Math.round((Number(score) / totalForBar) * 100);
                    return (
                      <div
                        className="inline-flex items-center gap-1.5 text-xs tabular-nums"
                        key={cat}
                      >
                        <span className={cn('inline-block size-2 rounded-xs', toneSolidBg[color])} />
                        <span className="font-medium text-body">{cat}</span>
                        <span className="font-bold text-foreground">
                          {formatScore(Number(score))} 分
                        </span>
                        <span className="text-muted-foreground">({pct}%)</span>
                      </div>
                    );
                  })}
                </div>
              </Card>
            )}

            {/* 评分矩阵完整表格 */}
            <Table stackOnMobile containerClassName="max-w-full overflow-x-auto">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-15 text-center">序号</TableHead>
                  <TableHead className="w-27.5">类别</TableHead>
                  <TableHead className="w-46.25">评分项</TableHead>
                  <TableHead className="w-22 text-center">分值</TableHead>
                  <TableHead>评分标准与拿满分要求</TableHead>
                  {hasEvidenceColumn && <TableHead className="w-51.25">拿分要点 / 证明材料</TableHead>}
                  <TableHead className="w-42.5">建议应答章节</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {matrix.rows.map((row, idx) => {
                  const catColor = getScoreCategoryColor(row.category || '', idx);
                  return (
                    <TableRow key={idx}>
                      <TableCell
                          className="text-center align-top font-semibold text-muted-foreground tabular-nums"
                      >
                        {row.seq ?? idx + 1}
                      </TableCell>
                      <TableCell className="align-top">
                        <Badge variant="neutral" className="text-body">
                          <span className={cn('size-1.5 shrink-0 rounded-full', toneSolidBg[catColor])} />
                          <span>{row.category || '未分类'}</span>
                        </Badge>
                      </TableCell>
                      <TableCell className="align-top font-semibold text-foreground">
                        <div className="text-sm leading-normal">{row.item}</div>
                        {(row.clause_no || row.source) && (
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 font-normal">
                            {row.clause_no && (
                              <span className="font-mono text-xs text-muted-foreground">
                                {row.clause_no}
                              </span>
                            )}
                            {renderSourceBadge(row.source)}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-center align-top">
                        <Badge
                            variant="success"
                          className="font-bold tabular-nums"
                        >
                          {formatScore(Number(row.score) || 0)} 分
                        </Badge>
                      </TableCell>
                      <TableCell
                          className="align-top text-sm leading-relaxed text-body"
                      >
                        {row.criteria || '-'}
                      </TableCell>
                      {hasEvidenceColumn && (
                        <TableCell
                            className="align-top text-xs leading-relaxed text-body"
                        >
                          {row.evidence_or_focus || (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </TableCell>
                      )}
                      <TableCell className="align-top">
                        {row.response_section ? (
                          <Badge
                              variant="primary"
                            className="h-auto rounded-sm px-2 py-1 leading-snug whitespace-normal"
                          >
                            <BookOpen className="shrink-0" />
                            <span>{row.response_section}</span>
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">-</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
              <TableFooter>
                <TableRow className="border-t border-t-input bg-muted/50">
                  <TableCell
                      className="px-3.5 py-3 font-semibold text-foreground"
                    colSpan={3}
                  >
                    总计（{matrix.rows.length} 个评分项）
                  </TableCell>
                  <TableCell
                      className="px-3.5 py-3 text-center text-base font-bold text-success-strong tabular-nums"
                  >
                    {formatScore(matrix.total_score)} 分
                  </TableCell>
                  <TableCell colSpan={hasEvidenceColumn ? 3 : 2} />
                </TableRow>
              </TableFooter>
            </Table>
          </>
        )}
      </div>
    );
  };

  const renderRiskAlertTab = () => {
    const riskData = effectiveRiskData;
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
        {!riskData ? (
          <Empty size="lg" className="gap-5 border border-dashed border-input bg-muted/50 px-6 py-12">
            <EmptyHeader className="max-w-130">
              <EmptyMedia>
                <Shield className="size-8 text-muted-foreground/70" />
              </EmptyMedia>
              <EmptyTitle>尚未深度扫描控标风险</EmptyTitle>
              <EmptyDescription>排查排他性参数、倾向性评分及苛刻合同条款，输出应对与澄清建议。</EmptyDescription>
            </EmptyHeader>
            <Button
              variant="primary"
              type="button"
              onClick={handleRiskAlert}
              disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
            >
              {riskLoading ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <ShieldAlert />
              )}
              <span>{riskLoading ? '正在深度扫描控标风险...' : '深度扫描控标风险'}</span>
            </Button>
          </Empty>
        ) : (
          <>
            {/* 紧凑单行风险等级筛选条，右侧为综合等级与深度扫描入口 */}
            <div
              className="flex flex-wrap items-center gap-2.5 md:gap-2 mb-3.5 max-w-full justify-between"
            >
              <ToggleGroup
                type="single"
                variant="segmented"
                size="sm"
                rovingFocus={false}
                aria-label="按风险等级筛选"
                value={severityFilter}
                // 再次点击已选中的等级时 Radix 给出空值：回到“全部风险”
                onValueChange={(next) => setSeverityFilter((next || 'all') as SeverityFilter)}
              >
                <ToggleGroupItem value="all">
                  <span>全部风险</span>
                  <TabsCount>{allRisks.length}</TabsCount>
                </ToggleGroupItem>
                {sevCards.map((card) => {
                  const active = severityFilter === card.key;
                  // 未选中时，有致命 / 高风险条目的计数用红 / 黄色突出
                  const emphasize = !active && card.count > 0 && (card.key === 'critical' || card.key === 'high');
                  return (
                    <ToggleGroupItem key={card.key} value={card.key}>
                      <span>{card.label}</span>
                      <TabsCount
                        className={cn(
                          emphasize &&
                            (card.key === 'critical'
                              ? 'bg-destructive-soft text-destructive'
                              : 'bg-warning-soft text-warning-strong'),
                        )}
                      >
                        {card.count}
                      </TabsCount>
                    </ToggleGroupItem>
                  );
                })}
              </ToggleGroup>

              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={overallMeta.tone}>综合等级：{overallMeta.label}</Badge>
                <Tooltip
                  content="排查排他性指标、苛刻商务条款与高主观分，输出法规依据与澄清建议。"
                >
                  <Button
                    variant="soft"
                    size="sm"
                    type="button"
                    onClick={handleRiskAlert}
                    disabled={loading || kpLoading || mandatoryLoading || matrixLoading || riskLoading}
                  >
                    {riskLoading ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Shield />
                    )}
                    <span>{riskLoading ? '正在深度扫描控标风险...' : '深度扫描控标风险'}</span>
                  </Button>
                </Tooltip>
              </div>
            </div>

            {/* 总体应对建议（超过 2 条时默认折叠，避免文字墙） */}
            {riskData.actionable_recommendations && riskData.actionable_recommendations.length > 0 && (
              <Collapsible asChild defaultOpen={riskData.actionable_recommendations.length <= 2}>
                <Alert variant="info" className="mb-3.5 block px-2 py-1.5">
                  <CollapsibleTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto min-h-9 w-full justify-start gap-1.5 px-1.5 py-1 text-left text-sm font-semibold whitespace-normal text-current md:min-h-7.5 hover:not-disabled:bg-primary-border/40 hover:not-disabled:text-current"
                    >
                      <Scale />
                      <span>
                        总体应对与质疑建议（共 {riskData.actionable_recommendations.length} 条）
                      </span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <ul
                      className="mx-0 mt-1 mb-1 pr-1.5 pl-6 text-xs leading-relaxed text-body"
                    >
                      {riskData.actionable_recommendations.map((rec, i) => (
                        <li key={i}>{rec}</li>
                      ))}
                    </ul>
                  </CollapsibleContent>
                </Alert>
              </Collapsible>
            )}

            {/* 风险条款详情卡片列表（致命/高风险默认展开，中/低风险默认展示摘要按需展开） */}
            {filteredRisks.length === 0 ? (
              <Empty className="gap-2.5 rounded-md border bg-muted/50 px-5 py-8">
                <EmptyDescription>当前筛选等级下暂无风险条款</EmptyDescription>
                {severityFilter !== 'all' && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setSeverityFilter('all')}
                  >
                    显示全部
                  </Button>
                )}
              </Empty>
            ) : (
              <div className="flex flex-col gap-2.5">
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
                    riskKey in expandedRiskKeys
                      ? Boolean(expandedRiskKeys[riskKey])
                      : sevKey === 'critical' || sevKey === 'high';
                  const hasDetailBlocks = Boolean(
                    clauseText || risk.legal_basis || suggestionText || risk.negotiation_points,
                  );

                  return (
                    <Collapsible
                      key={riskKey}
                      asChild
                      open={isExpanded}
                      onOpenChange={(open) => setExpandedRiskKeys((prev) => ({ ...prev, [riskKey]: open }))}
                    >
                    <Card className={cn('gap-0 border-l-3 px-4 py-3 md:py-3', meta.accentClass)}>
                      <div
                        className={cn('flex flex-wrap items-center gap-2', risk.analysis || isExpanded ? 'mb-2' : 'mb-0')}
                      >
                        {/* 左列：等级/类别标签与风险标题，标题过长时在本列内换行，不把右侧按钮挤到下一行 */}
                        <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-2">
                          <Badge variant={meta.tone}>{meta.label}</Badge>
                          <Badge variant="neutral" className="text-body">
                            {catLabel}
                          </Badge>
                          <span className="text-sm font-semibold text-foreground">
                            {risk.title || catLabel}
                          </span>
                        </div>
                        <div
                          className="ml-auto inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
                        >
                          {renderSourceBadge(risk.source)}
                          {locationText && (
                            <Badge
                              variant="neutral"
                              className="min-w-0 font-mono"
                              title={locationText}
                            >
                              <span className="min-w-0 truncate">{locationText}</span>
                            </Badge>
                          )}
                          {hasDetailBlocks && (
                            <CollapsibleTrigger asChild>
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                className="shrink-0 h-6 px-2 py-0 text-xs"
                              >
                                {isExpanded ? <ChevronDown /> : <ChevronRight />}
                                <span>{isExpanded ? '收起详情' : '原文与建议'}</span>
                              </Button>
                            </CollapsibleTrigger>
                          )}
                        </div>
                      </div>

                      {risk.analysis && (
                        <div
                          className={cn('text-sm leading-relaxed text-foreground', isExpanded ? 'mb-2' : 'mb-0')}
                        >
                          <strong className="text-muted-foreground">风险分析：</strong>
                          {risk.analysis}
                        </div>
                      )}

                      <CollapsibleContent>
                          {clauseText && (
                            <div
                              className="mb-2 rounded-r-sm border-l-3 border-l-input bg-muted/50 px-3 py-2 text-xs leading-relaxed text-body"
                            >
                              <strong className="text-muted-foreground">原文条款：</strong>
                              {clauseText}
                            </div>
                          )}

                          {risk.legal_basis && (
                            <div
                              className="mb-2 text-xs leading-relaxed text-muted-foreground"
                            >
                              <strong className="text-body">法律依据：</strong>
                              {risk.legal_basis}
                            </div>
                          )}

                          {(suggestionText || risk.negotiation_points) && (
                            <div
                              className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-2.5 border-t border-dashed border-t-border pt-2 text-xs leading-relaxed"
                            >
                              {suggestionText && (
                                <div
                                  className="rounded-sm bg-muted/50 px-2.5 py-2 text-body"
                                >
                                  <strong className="text-success-strong">应对建议：</strong>
                                  {suggestionText}
                                </div>
                              )}
                              {risk.negotiation_points && (
                                <div
                                  className="rounded-sm bg-muted/50 px-2.5 py-2 text-body"
                                >
                                  <strong className="text-warning-strong">质疑 / 澄清要点：</strong>
                                  {risk.negotiation_points}
                                </div>
                              )}
                            </div>
                          )}
                      </CollapsibleContent>
                    </Card>
                    </Collapsible>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  // 任务提示与错误：结果页渲染在头部进度条位置，其余步骤渲染在卡片底部，保证操作后能立即看到
  const renderFeedback = (placement: 'top' | 'bottom') => {
    if (notices.length === 0 && !error) return null;
    const spacing = placement === 'top' ? 'mb-4' : 'mt-4';
    return (
      <>
        {notices.length > 0 && (
          <Alert variant="warning" className={spacing}>
            <AlertCircle />
            <AlertTitle>提示（{notices.length}）</AlertTitle>
            <AlertDescription className="flex flex-col gap-1">
              {notices.map((n, i) => (
                <div key={i}>{n}</div>
              ))}
            </AlertDescription>
          </Alert>
        )}

        {error && (
          <Alert variant="danger" role="alert" className={spacing}>
            <AlertCircle />
            <AlertDescription>
              {error}
              {isLlmConfigErrorMessage(error) && !canManageLlm
                ? '（请联系管理员在平台设置中检查或配置 AI 模型）'
                : ''}
            </AlertDescription>
            {isLlmConfigErrorMessage(error) && canManageLlm && (
              <AlertAction>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => navigate('/settings?tab=llm')}
                >
                  <Settings />
                  <span>前往配置 AI 模型</span>
                  <ArrowRight />
                </Button>
              </AlertAction>
            )}
          </Alert>
        )}
      </>
    );
  };

  const renderDoneWorkbench = () => {
    const anyBusy = loading || refineLoading || kpLoading || mandatoryLoading || matrixLoading || riskLoading;
    if (!interpretResult && !anyBusy) return null;

    if (interpretResult && !interpretResult.success && !anyBusy) {
      return (
        <>
          <Alert variant="danger">
            <AlertCircle />
            <AlertTitle className="text-base">解读失败</AlertTitle>
            <AlertDescription>
              {interpretResult.error || '未知错误'}
              {isLlmConfigErrorMessage(interpretResult.error) && !canManageLlm
                ? '（请联系管理员在平台设置中检查或配置 AI 模型）'
                : ''}
            </AlertDescription>
            {isLlmConfigErrorMessage(interpretResult.error) && canManageLlm && (
              <AlertAction>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => navigate('/settings?tab=llm')}
                >
                  <Settings />
                  <span>前往配置 AI 模型</span>
                  <ArrowRight />
                </Button>
              </AlertAction>
            )}
          </Alert>
          <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mt-5">
            <Button
              variant="secondary"
              type="button"
              onClick={() => goToStep('interpret')}
            >
              <ChevronLeft />
              <span>返回上一步</span>
            </Button>
            <Button
              variant="primary"
              type="button"
              onClick={handleInterpret}
              disabled={loading}
            >
              {loading ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : (
                <FileSearch />
              )}
              <span>重新解读</span>
            </Button>
          </div>
        </>
      );
    }

    const tabs: Array<{
      key: ResultTab;
      label: string;
      desc: string;
      icon: React.ReactNode;
      count?: number;
    }> = [
      {
        key: 'key_points',
        label: '核心要点清单',
        desc: '技术参数、资格红线、评分、商务、递交与风险 6 大类清单',
        icon: <ListChecks className="size-4" />,
      },
      {
        key: 'structure',
        label: '目录与格式',
        desc: '查看各招标文件章节目录树、起止页码与《投标文件格式与组成清单》',
        icon: <FolderTree className="size-4" />,
        count: structureBadgeCount > 0 ? structureBadgeCount : undefined,
      },
      {
        key: 'mandatory',
        label: '废标红线核验',
        desc: '汇总不可偏离的 ★/▲ 参数、废标条款、资格与商务底线',
        icon: <Shield className="size-4" />,
      },
      {
        key: 'scoring_matrix',
        label: '评分细则表',
        desc: '分值占比、拿满分标准与建议应答章节',
        icon: <BarChart3 className="size-4" />,
      },
      {
        key: 'risk_alert',
        label: '风险与澄清建议',
        desc: '排查排他性指标与苛刻条款，提供应对与澄清建议',
        icon: <ShieldAlert className="size-4" />,
      },
      {
        key: 'dimensions',
        label: '项目基础信息',
        desc: '项目概况、时间节点、保证金、开标要求与联系人台账',
        icon: <BookOpen className="size-4" />,
      },
    ];

    return (
      <div className="min-w-0 max-w-full">
        {/* 顶部简洁概览与辅助操作栏（不与主操作「下一步：投标生成」争抢视觉焦点） */}
        <SectionHeader
          className="mb-3.5 border-b pb-3"
          icon={<CheckCircle2 />}
          iconTone="success"
          title="解读结果总览"
          // 两组按钮：文件（增补/重传）与结果（重新解读、导出报告）；放不下时以组为单位换行，结果组不拆开
          actionsClassName="justify-end"
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => goToStep('upload')}
                disabled={anyBusy}
              >
                <Upload />
                <span>增补/重传文件</span>
              </Button>

              <div className="flex flex-wrap items-center gap-2">
                <Tooltip content="按你的修改意见定向补充或修正特定维度与评分细则，保留未提及的已有结果，并自动归档修改前版本。">
                  <Button
                    variant="soft"
                    size="sm"
                    type="button"
                    onClick={() => openAssistantDrawer('refine')}
                    disabled={!hasInterpretResult || anyBusy}
                  >
                    {refineLoading ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <SlidersHorizontal />
                    )}
                    <span>按建议补充/重解</span>
                  </Button>
                </Tooltip>

                <Tooltip content="直接针对招标文件原文提问核对细节，回答附带逐字原文引用与核验标识。">
                  <Button
                    variant="soft"
                    size="sm"
                    type="button"
                    disabled={!hasInterpretResult || anyBusy}
                    onClick={() => openAssistantDrawer('qa')}
                  >
                    <MessageSquareText />
                    <span>向招标文件提问</span>
                    {qaHistory.length > 0 && (
                      <Badge variant="primary" className="ml-0.5 px-1.5 py-0 text-[11px] tabular-nums">
                        {qaHistory.length}
                      </Badge>
                    )}
                  </Button>
                </Tooltip>
              </div>

              <div className="flex flex-nowrap items-center gap-2">
              <Tooltip content="重新分析整本招标书，刷新全部基础信息、重点清单、评分细则与风险。">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={handleInterpret}
                  disabled={anyBusy}
                >
                  {loading ? (
                    <Spinner className="size-3.5" aria-hidden="true" />
                  ) : (
                    <RefreshCw />
                  )}
                  <span>重新解读</span>
                </Button>
              </Tooltip>

              <DropdownMenu open={showExportMenu} onOpenChange={setShowExportMenu}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={exportingFormat !== null}
                  >
                    {exportingFormat !== null ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Download />
                    )}
                    <span>{exportingFormat !== null ? '导出中...' : '导出报告'}</span>
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-52.5">
                  <DropdownMenuItem onSelect={() => void handleExport('html')}>
                    <Download />
                    <span>网页报告（.html，可打印为 PDF）</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void handleExport('markdown')}>
                    <FileText />
                    <span>纯文本报告（.md）</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              </div>
            </>
          }
          meta={
            (overviewCounts.mandatory || overviewCounts.scoring || overviewCounts.risk) && (
              <>
                {overviewCounts.mandatory && (() => {
                  const tone: Tone =
                    overviewCounts.mandatory.star > 0 || overviewCounts.mandatory.disqualification > 0
                      ? 'danger'
                      : 'neutral';
                  return (
                    <Tooltip content="查看废标红线核验">
                      <BadgeButton
                        variant={tone}
                        onClick={() => setActiveTab('mandatory')}
                        className="border-transparent tabular-nums"
                      >
                        ★ 强制 {overviewCounts.mandatory.star} · ▲ 重要 {overviewCounts.mandatory.triangle} · 废标红线{' '}
                        {overviewCounts.mandatory.disqualification}
                      </BadgeButton>
                    </Tooltip>
                  );
                })()}
                {overviewCounts.scoring && (
                  <Tooltip content="查看评分细则表">
                    <BadgeButton
                      variant="success"
                      onClick={() => setActiveTab('scoring_matrix')}
                      className="border-transparent tabular-nums"
                    >
                      评分 {overviewCounts.scoring.count} 项 · {formatScore(overviewCounts.scoring.total)} 分
                    </BadgeButton>
                  </Tooltip>
                )}
                {overviewCounts.risk && (() => {
                  const tone: Tone = overviewCounts.risk.severe > 0 ? 'warning' : 'neutral';
                  return (
                    <Tooltip content="查看风险与澄清建议">
                      <BadgeButton
                        variant={tone}
                        onClick={() => setActiveTab('risk_alert')}
                        className="border-transparent tabular-nums"
                      >
                        致命/高风险 {overviewCounts.risk.severe} · 共 {overviewCounts.risk.total} 条
                      </BadgeButton>
                    </Tooltip>
                  );
                })()}
              </>
            )
          }
        />

        {/* 全量解读及 4 类单项后台任务的内联进度条 */}
        {anyBusy && taskInfo && (
          <Alert variant="info" layout="stacked" className="mb-4 px-4 py-3">
            <AlertHeader className="flex-nowrap">
              <AlertTitle>
                <Spinner className="size-3.5" aria-hidden="true" />
                <span>
                  {taskInfo.message ||
                    (refineLoading
                      ? '正在按修改建议定向补充/修正解读...'
                      : kpLoading
                        ? '正在提炼要点...'
                        : matrixLoading
                          ? '正在提取评分细则表...'
                          : riskLoading
                            ? '正在深度扫描控标风险...'
                            : mandatoryLoading
                              ? '正在深度扫描废标红线...'
                              : '正在重新执行全量深度解读...')}
                </span>
              </AlertTitle>
              <div className="inline-flex shrink-0 items-center gap-2.5">
                <span className="font-semibold tabular-nums">{Math.round((taskInfo.progress || 0) * 100)}%</span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleCancelTask()}
                  disabled={cancellingTask}
                  className="h-6 px-2 py-0 text-xs"
                >
                  <StopCircle />
                  <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                </Button>
              </div>
            </AlertHeader>
            <Progress
              aria-label="解读任务进度"
              value={Math.round((taskInfo.progress || 0) * 100)}
              size="sm"
            />
          </Alert>
        )}

        {renderFeedback('top')}

        {/* 全工作台主视图标签页 */}
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as ResultTab)} className="gap-3.5">
          <TabsList variant="underline" aria-label="招标解读结果视图">
            {tabs.map((tab) => (
              <Tooltip key={tab.key} content={tab.desc} wrapperClassName="shrink-0">
                <TabsTrigger value={tab.key}>
                  {tab.icon}
                  <span>{tab.label}</span>
                  {typeof tab.count === 'number' && tab.count > 0 && (
                    <TabsCount>{tab.count}</TabsCount>
                  )}
                </TabsTrigger>
              </Tooltip>
            ))}
          </TabsList>

          {/* 当前激活标签页主体内容 */}
          <TabsContent value="key_points">{activeTab === 'key_points' && renderKeyPointsTab()}</TabsContent>
          <TabsContent value="structure">{activeTab === 'structure' && renderStructureTab()}</TabsContent>
          <TabsContent value="mandatory">{activeTab === 'mandatory' && renderMandatoryTab()}</TabsContent>
          <TabsContent value="scoring_matrix">{activeTab === 'scoring_matrix' && renderScoringMatrixTab()}</TabsContent>
          <TabsContent value="risk_alert">{activeTab === 'risk_alert' && renderRiskAlertTab()}</TabsContent>
          <TabsContent value="dimensions">{activeTab === 'dimensions' && renderDimensionsTab()}</TabsContent>
        </Tabs>
      </div>
    );
  };

  // 与 renderDoneWorkbench 的主视图分支条件一致：此时提示与错误改在结果页头部展示
  const resultWorkbenchActive =
    currentStep === 'done' &&
    !restoring &&
    !restoreError &&
    (loading ||
      refineLoading ||
      kpLoading ||
      mandatoryLoading ||
      matrixLoading ||
      riskLoading ||
      Boolean(interpretResult?.success));

  if (!selectedProjectId) {
    return (
      <PageContainer>
        <div className="-mb-4">
          <StepHeader
            step={1}
            title="招标解读"
            helpKey="interpret"
            subtitle="提取实质性红线、评分细则与风险要点"
            nextPath="/generate"
            nextLabel="下一步：投标生成"
          />
        </div>

        <Card className="py-0 md:py-0">
          <Empty size="lg" className="gap-5 px-6 py-14">
            <EmptyHeader className="max-w-105">
              <EmptyMedia className="mb-1">
                <AlertCircle className="size-8 text-warning" />
              </EmptyMedia>
              <EmptyTitle>请先新建或选择一个投标项目</EmptyTitle>
              <EmptyDescription>请先在工作台或顶部栏创建或选择项目。</EmptyDescription>
            </EmptyHeader>
            <Button
              variant="primary"
              type="button"
              onClick={() => navigate('/dashboard')}
            >
              <span>前往工作台新建/选择项目</span>
            </Button>
          </Empty>
        </Card>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <div className="-mb-4">
        <StepHeader
          step={1}
          title="招标解读"
          helpKey="interpret"
          subtitle="提取实质性红线、评分细则与风险要点"
          nextPath="/generate"
          nextLabel="下一步：投标生成"
        />
      </div>

      {llmReady === false && !llmGuideDismissed && (
        <Alert variant="warning">
          <Sparkles />
          <AlertDescription>
            {canManageLlm
              ? '当前尚未配置默认对话模型，上传解析后执行 AI 解读前请先填写 AI 平台密钥。'
              : '当前尚未配置对话模型，暂时无法启动 AI 解读，请联系管理员完成配置。'}
          </AlertDescription>
          {canManageLlm && (
            <AlertAction>
              <Button
                variant="primary"
                size="sm"
                type="button"
                onClick={() => navigate('/settings?tab=llm')}
              >
                <Settings />
                <span>前往配置 AI 模型</span>
                <ArrowRight />
              </Button>
            </AlertAction>
          )}
          <AlertClose onClick={() => setLlmGuideDismissed(true)} aria-label="暂时收起模型配置提示" tooltip="暂时收起" />
        </Alert>
      )}

      {/* 未进入完成结果页时才显示上传/解析/AI 解读子步骤条，避免完成页导航堆叠 */}
      {currentStep !== 'done' && (
        <Tabs
          value={currentStep}
          onValueChange={(next) => goToStep(next as Step)}
          // 方向键只移动焦点，回车 / 空格才切换步骤
          activationMode="manual"
        >
          <TabsList aria-label="招标解读子步骤">
            {STEP_CONFIG.map((step, i) => {
              const isCurrent = i === stepIndex;
              const reachableMax = Math.max(stepIndex, maxReachableStepIndex);
              const isReachable = !loading && !restoring && !restoreError && i <= reachableMax;
              const isDone = isStepCompleted(step.key);
              const Icon = step.icon;
              const isDisabled = !isReachable && !isCurrent;
              return (
                <Tooltip
                  key={step.key}
                  disabled={!isDisabled}
                  content={isDisabled ? '请先完成前置步骤' : ''}
                  wrapperClassName="shrink-0"
                >
                  <TabsTrigger
                    value={step.key}
                    disabled={isDisabled}
                    className={cn(isCurrent && 'cursor-default')}
                  >
                    {!isCurrent && isDone ? (
                      <CheckCircle2 className="text-success" />
                    ) : (
                      <Icon />
                    )}
                    <span>{step.label}</span>
                  </TabsTrigger>
                </Tooltip>
              );
            })}
          </TabsList>
        </Tabs>
      )}

      <Card className="min-w-0 max-w-full">
      <CardContent>
        {!restoring && !restoreError && hasUnparsedDocs && (
          <Alert variant="warning" className="mb-4">
            <AlertTriangle />
            <AlertDescription>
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
            </AlertDescription>
            <AlertAction>
              {currentStep !== 'parse' ? (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setCurrentStep('parse');
                    setError('');
                  }}
                >
                  <FileSearch />
                  <span>前往解析文件</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={loading}
                  onClick={() => void handleParse()}
                >
                  <FileSearch />
                  <span>开始解析</span>
                </Button>
              )}
            </AlertAction>
          </Alert>
        )}

        {restoring ? (
          <Empty className="gap-3">
            <Spinner className="size-7 text-primary" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">正在恢复项目状态...</p>
          </Empty>
        ) : restoreError ? (
          <Empty size="lg" className="gap-5 px-6 py-12">
            <EmptyHeader className="max-w-115">
              <EmptyMedia variant="icon" tone="danger" className="[&_svg:not([class*='size-'])]:size-6">
                <AlertCircle />
              </EmptyMedia>
              <EmptyTitle>项目招标解读状态加载失败</EmptyTitle>
              <EmptyDescription>{restoreError}</EmptyDescription>
            </EmptyHeader>
            <Button
              variant="primary"
              type="button"
              onClick={() => void restoreProjectState(selectedProjectId)}
            >
              <RefreshCw />
              <span>重试加载</span>
            </Button>
          </Empty>
        ) : (
          currentStep === 'upload' && (
            <>
              <div
                className={cn(
                  'cursor-pointer rounded-lg border-[1.5px] border-dashed px-6 py-10 text-center transition-colors outline-none',
                  focusRing,
                  dragOver ? 'border-primary bg-primary-soft' : 'border-input bg-muted/50',
                )}
                role="button"
                tabIndex={0}
                aria-label="选择招标文件上传"
                onClick={() => document.getElementById('file-input')?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    document.getElementById('file-input')?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  addPendingFiles(Array.from(e.dataTransfer.files));
                }}
              >
                <div
                  className="mb-3 inline-flex size-11 items-center justify-center rounded-lg border bg-card"
                >
                  <Upload className="size-5 text-primary" />
                </div>
                <p className="m-0 text-base font-semibold text-foreground">
                  点击或拖拽上传招标文件
                </p>
                <p className="mt-1.5 text-sm text-muted-foreground">
                  支持 PDF / Word / WPS / TXT / Markdown，可多选上传
                </p>
                <input
                  className="hidden"
                  id="file-input"
                  type="file"
                  accept=".pdf,.docx,.doc,.txt,.wps,.md"
                  multiple
                  onChange={(e) => {
                    addPendingFiles(Array.from(e.target.files || []));
                    e.target.value = '';
                  }}
                />
              </div>

              {files.length > 0 && (
                <div className="mt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-2">
                    <h4 className="m-0 text-sm font-semibold text-foreground">
                      待上传文件 ({files.length})
                    </h4>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => setFiles([])}
                      className="text-destructive hover:not-disabled:text-destructive"
                    >
                      清空全部
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {files.map((f, i) => (
                      <div
                        className="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-md border bg-muted/50 px-3 py-2.5"
                        key={i}
                      >
                        <File className="size-4 shrink-0 text-primary" />
                        <span
                          className="min-w-0 flex-1 text-sm wrap-anywhere text-foreground"
                        >
                          {f.name}
                        </span>
                        <span
                          className="text-xs text-muted-foreground tabular-nums"
                        >
                          {formatFileSize(f.size)}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          type="button"
                          aria-label={`移除 ${f.name}`}
                          onClick={() => setFiles((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          <X />
                        </Button>
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2.5">
                    <Button
                      variant="primary"
                      size="lg"
                      type="button"
                      onClick={() => void handleUploadAndInterpret()}
                      disabled={loading || !selectedProjectId}
                      className="flex-[2_1_240px]"
                    >
                      {loading ? (
                        <Spinner className="size-4" aria-hidden="true" />
                      ) : (
                        <Sparkles />
                      )}
                      <span>
                        {loading ? '正在上传并解读...' : `上传并一键 AI 解读（${files.length} 份文件）`}
                      </span>
                    </Button>
                    <Tooltip content="仅上传文件，稍后手动分步解析与解读" wrapperClassName="flex-[1_1_140px]">
                      <Button
                        variant="secondary"
                        size="lg"
                        type="button"
                        onClick={() => void handleUpload()}
                        disabled={loading || !selectedProjectId}
                        className="w-full"
                      >
                        <Upload />
                        <span>仅上传文件</span>
                      </Button>
                    </Tooltip>
                  </div>
                </div>
              )}

              {visibleDocuments.length > 0 && (
                <div
                  className="mt-5 rounded-md border bg-muted/50 px-4 py-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-2.5">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="size-4 text-success" />
                      <span className="text-sm font-semibold text-foreground">
                        已上传 {visibleDocuments.length} 份文件
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant={files.length === 0 && (hasUnparsedDocs || !hasInterpretResult) ? 'primary' : 'secondary'}
                        size="sm"
                        type="button"
                        onClick={() => goToStep('parse')}
                      >
                        <span>前往解析文件</span>
                        <ChevronRight />
                      </Button>
                      {hasInterpretResult && (
                        <Button
                          variant={files.length === 0 && !hasUnparsedDocs ? 'primary' : 'soft'}
                          size="sm"
                          type="button"
                          onClick={() => goToStep('done')}
                        >
                          <CheckCircle2 />
                          <span>返回解读结果</span>
                        </Button>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {visibleDocuments.map((d) => {
                      const docStats = formatDocumentStatsSummary(d);
                      return (
                      <div
                        className="flex flex-wrap items-center gap-2 text-xs text-body"
                        key={d.id}
                      >
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                        <span
                          className="min-w-0 flex-1 truncate"
                          title={d.file_name}
                        >
                          {d.file_name}
                        </span>
                        <span className="shrink-0 text-muted-foreground tabular-nums">
                          {formatFileSize(d.file_size)}
                          {docStats.length > 0 ? ` · ${docStats.join(' · ')}` : ''}
                        </span>
                        {d.parsed ? (
                          <Badge variant="success">已解析</Badge>
                        ) : (
                          <Badge variant="warning">待解析</Badge>
                        )}
                        {confirmDeleteDocId === d.id ? (
                          <div className="inline-flex shrink-0 items-center gap-1">
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              disabled={loading || deletingDocId === d.id}
                              onClick={() => void handleDeleteDocument(d.id)}
                              className="h-6 px-2 py-0 text-2xs"
                            >
                              {deletingDocId === d.id ? '删除中...' : '确认删除'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={deletingDocId === d.id}
                              onClick={() => setConfirmDeleteDocId(null)}
                              className="h-6 px-2 py-0 text-2xs"
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <Tooltip content="删除该招标文件" wrapperClassName="shrink-0">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              type="button"
                              aria-label={`删除 ${d.file_name}`}
                              disabled={loading || deletingDocId === d.id}
                              onClick={() => setConfirmDeleteDocId(d.id)}
                              className="text-destructive hover:not-disabled:text-destructive"
                            >
                              <Trash2 />
                            </Button>
                          </Tooltip>
                        )}
                      </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )
        )}

        {!restoring && !restoreError && currentStep === 'parse' && (
          <>
            <div className="mb-4">
              <h4 className="mb-2.5 text-base font-semibold text-foreground">
                已上传文件 ({visibleDocuments.length})
              </h4>
              <div className="flex flex-col gap-2">
                {visibleDocuments.map((d) => {
                  const docStats = formatDocumentStatsSummary(d);
                  return (
                  <div
                    className={cn(
                      'flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-md border border-l-3 bg-card px-3.5 py-2.5',
                      d.parsed ? 'border-l-success' : 'border-l-input',
                    )}
                    key={d.id}
                    >
                      <FileText className={cn('size-5 shrink-0', d.parsed ? 'text-success' : 'text-primary')} />
                      <div className="min-w-0 flex-[1_1_180px]">
                        <div className="text-sm font-medium wrap-anywhere text-foreground">
                          {d.file_name}
                        </div>
                      <div
                        className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums"
                      >
                        <span>{formatFileSize(d.file_size)}</span>
                        {docStats.map((stat) => (
                          <span key={stat}>· {stat}</span>
                        ))}
                      </div>
                    </div>
                    {/* 状态徽标与操作按钮作为一组：窄屏时整组换到下一行并靠右，不拆散 */}
                    <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5">
                    <Badge variant={d.parsed ? 'success' : 'warning'}>
                      {d.parsed ? '已解析' : '待解析'}
                    </Badge>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handlePreviewDoc(d.id, d.file_name)}
                      disabled={previewLoadingId !== null}
                    >
                      {previewLoadingId === d.id ? (
                        <Spinner className="size-3.5" aria-hidden="true" />
                      ) : (
                        <Eye />
                      )}
                      <span>{previewLoadingId === d.id ? '加载中...' : '预览'}</span>
                    </Button>
                    {confirmDeleteDocId === d.id ? (
                      <div className="inline-flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="danger"
                          size="sm"
                          type="button"
                          disabled={loading || deletingDocId === d.id}
                          onClick={() => void handleDeleteDocument(d.id)}
                        >
                          {deletingDocId === d.id ? '删除中...' : '确认删除'}
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          disabled={deletingDocId === d.id}
                          onClick={() => setConfirmDeleteDocId(null)}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Tooltip content="删除该招标文件">
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => setConfirmDeleteDocId(d.id)}
                          disabled={loading || deletingDocId === d.id}
                          className="text-destructive hover:not-disabled:text-destructive"
                        >
                          <Trash2 />
                          <span>{deletingDocId === d.id ? '删除中...' : '删除'}</span>
                        </Button>
                      </Tooltip>
                    )}
                    </div>
                  </div>
                  );
                })}
              </div>
            </div>

            {loading ? (
              <Empty className="gap-0 px-5 py-10">
                <Spinner className="mb-3 size-8 text-primary" aria-hidden="true" />
                <p className="text-base font-medium text-foreground">
                  正在解析文件，提取文本和表格...
                </p>
                {taskInfo && (
                  <div className="mt-3.5 w-full max-w-105">
                    <Progress
                      aria-label="解析进度"
                      value={Math.round((taskInfo.progress || 0) * 100)}
                      size="sm"
                    />
                    <div
                      className="mt-2 flex items-center justify-between gap-2.5"
                    >
                      <p className="m-0 text-left text-xs text-muted-foreground">
                        {taskInfo.message || '处理中...'}
                      </p>
                      {taskInfo.taskId && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void handleCancelTask()}
                          disabled={cancellingTask}
                          className="shrink-0 h-6.5 px-2 py-0 text-xs"
                        >
                          <StopCircle />
                          <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )}
                <p className="mt-2.5 text-xs text-muted-foreground">
                  后台持续解析，切换页面不中断
                </p>
              </Empty>
            ) : parseResult ? (
              <div>
                <Alert variant="success" className="mb-4">
                  <CheckCircle2 />
                  <AlertDescription className="flex flex-wrap items-center gap-x-5 gap-y-2">
                    <span className="font-semibold">文件解析完成</span>
                    <span className="tabular-nums">
                      文本长度：{parseResult.text_length?.toLocaleString()} 字
                    </span>
                    <span className="tabular-nums">表格数：{parseResult.tables_count}</span>
                    <span className="tabular-nums">章节数：{parseResult.sections_count}</span>
                  </AlertDescription>
                </Alert>

                {parseResult.sections && parseResult.sections.length > 0 && (
                  <Collapsible className="mb-4 rounded-md border bg-muted/50 px-2 py-1.5">
                    <CollapsibleTrigger asChild>
                      <Button type="button" variant="ghost" className={DETAILS_TRIGGER_CLASS}>
                        <ChevronRight className="transition-transform" />
                        <span>查看识别到的文档章节结构（共 {parseResult.sections.length} 节）</span>
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                    <div
                      className="mx-1.5 mt-1.5 mb-1 max-h-55 overflow-auto border-t pt-2.5"
                    >
                      {parseResult.sections.map((s, i) => {
                        const pageRange = formatPageRangeLabel(s.page_start, s.page_end);
                        return (
                        <div
                          className="flex flex-wrap items-center gap-1.5 text-sm leading-relaxed text-body"
                          key={i}
                          style={{
                            paddingLeft: `${(s.level - 1) * 18}px`,
                          }}
                        >
                          <span
                            className="text-2xs font-medium text-primary"
                          >
                            {s.level === 1 ? '一级' : s.level === 2 ? '二级' : s.level === 3 ? '三级' : `${s.level}级`}
                          </span>
                          <span>{s.title}</span>
                          {s.file_name && visibleDocuments.length > 1 && (
                            <span className="text-2xs text-muted-foreground">({s.file_name})</span>
                          )}
                          {pageRange && (
                            <Badge variant="neutral" className="font-mono text-2xs tabular-nums">
                              {pageRange}
                            </Badge>
                          )}
                        </div>
                        );
                      })}
                    </div>
                    </CollapsibleContent>
                  </Collapsible>
                )}

                <div className="mt-4 flex flex-wrap justify-end gap-2">
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => goToStep('upload')}
                  >
                    <ChevronLeft />
                    <span>增补/重传文件</span>
                  </Button>
                  <Button
                    variant={hasUnparsedDocs ? 'primary' : 'soft'}
                    type="button"
                    onClick={handleParse}
                  >
                    {hasUnparsedDocs && <FileSearch />}
                    <span>{hasUnparsedDocs ? '开始解析' : '重新解析'}</span>
                  </Button>
                  <Button
                    variant={hasUnparsedDocs || hasInterpretResult ? 'secondary' : 'primary'}
                    type="button"
                    onClick={() => goToStep('interpret')}
                  >
                    <span>前往 AI 解读</span>
                    <ChevronRight />
                  </Button>
                  {hasInterpretResult && (
                    <Button
                      variant={hasUnparsedDocs ? 'secondary' : 'primary'}
                      type="button"
                      onClick={() => goToStep('done')}
                    >
                      <CheckCircle2 />
                      <span>返回解读结果</span>
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <Empty className="gap-4 px-5 py-8">
                <EmptyHeader>
                  <EmptyMedia className="mb-0.5">
                    <FileText className="size-8 text-muted-foreground/70" />
                  </EmptyMedia>
                  <EmptyDescription>文件已上传，待解析</EmptyDescription>
                </EmptyHeader>
                <EmptyContent className="max-w-none">
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => goToStep('upload')}
                  >
                    <ChevronLeft />
                    <span>增补/重传文件</span>
                  </Button>
                  <Button
                    variant="primary"
                    type="button"
                    onClick={() => void handleParseAndInterpret()}
                  >
                    <Sparkles />
                    <span>一键解析并 AI 解读</span>
                  </Button>
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={handleParse}
                  >
                    <FileSearch />
                    <span>仅解析文件</span>
                  </Button>
                </EmptyContent>
              </Empty>
            )}
          </>
        )}

        {!restoring && !restoreError && currentStep === 'interpret' && (
          <>
            {(() => {
              const parsedDocs = visibleDocuments.filter((d) => d.parsed);
              return (
                <Collapsible
                  className="mb-4 rounded-md border bg-muted/50 px-2 py-1.5"
                  defaultOpen={parsedDocs.length <= 2}
                >
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" className={DETAILS_TRIGGER_CLASS}>
                      <ChevronRight className="transition-transform" />
                      <span>已解析招标文件（{parsedDocs.length} 份）</span>
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                  <div className="mx-1.5 mt-1.5 mb-1 flex flex-col gap-1.5">
                    {parsedDocs.map((d) => {
                      const docStats = formatDocumentStatsSummary(d);
                      return (
                      <div
                        className="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-md border bg-card px-3 py-2"
                        key={d.id}
                      >
                        <FileText className="size-4 shrink-0 text-success" />
                        <div className="min-w-0 flex-[1_1_180px]">
                          <div className="text-sm wrap-anywhere text-foreground">
                            {d.file_name}
                          </div>
                          {docStats.length > 0 && (
                            <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
                              {docStats.join(' · ')}
                            </div>
                          )}
                        </div>
                        {/* 操作按钮作为一组：窄屏时整组换到下一行并靠右，不拆散 */}
                        <div className="ml-auto flex shrink-0 flex-nowrap items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void handlePreviewDoc(d.id, d.file_name)}
                          disabled={previewLoadingId !== null}
                        >
                          {previewLoadingId === d.id ? (
                            <Spinner className="size-3.5" aria-hidden="true" />
                          ) : (
                            <Eye />
                          )}
                          <span>{previewLoadingId === d.id ? '加载中...' : '预览'}</span>
                        </Button>
                        {confirmDeleteDocId === d.id ? (
                          <div className="inline-flex shrink-0 items-center gap-1.5">
                            <Button
                              variant="danger"
                              size="sm"
                              type="button"
                              disabled={loading || deletingDocId === d.id}
                              onClick={() => void handleDeleteDocument(d.id)}
                            >
                              {deletingDocId === d.id ? '删除中...' : '确认删除'}
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={deletingDocId === d.id}
                              onClick={() => setConfirmDeleteDocId(null)}
                            >
                              取消
                            </Button>
                          </div>
                        ) : (
                          <Tooltip content="删除该招标文件">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() => setConfirmDeleteDocId(d.id)}
                              disabled={loading || deletingDocId === d.id}
                              className="text-destructive hover:not-disabled:text-destructive"
                            >
                              <Trash2 />
                              <span>{deletingDocId === d.id ? '删除中...' : '删除'}</span>
                            </Button>
                          </Tooltip>
                        )}
                        </div>
                      </div>
                      );
                    })}
                  </div>
                  </CollapsibleContent>
                </Collapsible>
              );
            })()}

            {loading ? (
              <Empty className="gap-0 px-5 py-10">
                <Spinner className="mb-3 size-8 text-primary" aria-hidden="true" />
                <p className="text-base font-medium text-foreground">
                  正在进行全量 AI 解读...
                </p>
                {taskInfo && (
                  <div className="mt-3.5 w-full max-w-105">
                    <Progress
                      aria-label="AI 解读进度"
                      value={Math.round((taskInfo.progress || 0) * 100)}
                      size="sm"
                    />
                    <div
                      className="mt-2 flex items-center justify-between gap-2.5"
                    >
                      <p className="m-0 text-left text-xs text-muted-foreground">
                        {taskInfo.message || '处理中...'}
                      </p>
                      {taskInfo.taskId && (
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void handleCancelTask()}
                          disabled={cancellingTask}
                          className="shrink-0 h-6.5 px-2 py-0 text-xs"
                        >
                          <StopCircle />
                          <span>{cancellingTask ? '取消中...' : '取消任务'}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                )}
                <p className="mt-2.5 text-xs text-muted-foreground">
                  预计 1-3 分钟 · {replaceInterpret ? '覆盖历史解读' : '与历史结果合并'}
                </p>
              </Empty>
            ) : (
              <Empty className="gap-0 px-5 py-8">
                <FileSearch className="mb-3.5 size-8 text-primary" />
                {hasInterpretResult && (
                  <label
                    htmlFor="interpret-replace-history"
                    className="mb-5 inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
                  >
                    <Checkbox
                      id="interpret-replace-history"
                      checked={replaceInterpret}
                      onCheckedChange={(v) => setReplaceInterpret(v === true)}
                    />
                    <span>清空上次解读记录并重新分析（更换新招标文件时勾选）</span>
                  </label>
                )}
                <div className="flex flex-wrap justify-center gap-2.5">
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => goToStep('parse')}
                  >
                    <ChevronLeft />
                    <span>返回解析</span>
                  </Button>
                  <Button
                    variant={hasInterpretResult ? 'soft' : 'primary'}
                    type="button"
                    onClick={handleInterpret}
                  >
                    <FileSearch />
                    <span>{hasInterpretResult ? '重新全量 AI 解读' : '开始全量 AI 解读'}</span>
                  </Button>
                  {hasInterpretResult && (
                    <Button
                      variant="primary"
                      type="button"
                      onClick={() => goToStep('done')}
                    >
                      <CheckCircle2 />
                      <span>查看解读结果</span>
                    </Button>
                  )}
                </div>
              </Empty>
            )}
          </>
        )}

        {!restoring && !restoreError && currentStep === 'done' && renderDoneWorkbench()}

        {!restoring && !restoreError && analysisHistory.length > 0 && (() => {
          const restorableCount = analysisHistory.filter((item) =>
            isHistorySnapshotRestorable(item, currentTenderVersion, documents.length > 0),
          ).length;
          return (
            <Collapsible className="mt-5 rounded-md border bg-muted/40 px-2.5 py-2">
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" className={DETAILS_TRIGGER_CLASS}>
                  <ChevronRight className="transition-transform" />
                  <Clock className="size-4 text-muted-foreground" />
                  <span>
                    历史归档解读记录（共 {analysisHistory.length} 条
                    {restorableCount > 0 ? ` · ${restorableCount} 条同版本可回退` : ' · 仅只读'}）
                  </span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mx-1.5 mt-2 mb-1 flex flex-col gap-2 border-t pt-2.5">
                  <p className="m-0 text-xs text-muted-foreground">
                    定向补充/重解前或删换招标附件前自动归档的快照；与当前附件版本一致的快照支持一键回退恢复，跨附件旧版本仅支持只读追溯，不参与当前大纲/正文生成与评分覆盖核验。
                  </p>
                  {analysisHistory.map((item) => {
                    const rowsCount =
                      item.summary?.scoring_rows_count ??
                      (Array.isArray(item.analysis?.scoring_matrix?.rows)
                        ? item.analysis?.scoring_matrix?.rows.length
                        : 0);
                    const totalScore =
                      item.summary?.scoring_total_score ??
                      item.analysis?.scoring_matrix?.total_score ??
                      0;
                    const docsLabel =
                      item.document_names && item.document_names.length > 0
                        ? item.document_names.join('、')
                        : '（无附件名记录）';
                    const canRestore = isHistorySnapshotRestorable(
                      item,
                      currentTenderVersion,
                      documents.length > 0,
                    );
                    const isRestoringThis = restoringHistoryId === item.id;
                    const isConfirmingThis = confirmRestoreHistoryId === item.id;
                    return (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card px-3 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="neutral">{item.reason_label || item.reason}</Badge>
                            <Badge variant={canRestore ? 'success' : 'warning'} className="font-mono">
                              {item.tender_version}
                            </Badge>
                            {canRestore ? (
                              <Badge variant="success">当前附件版本 · 可回退</Badge>
                            ) : (
                              <Badge variant="warning">旧附件版本 · 仅只读</Badge>
                            )}
                            <span className="text-muted-foreground tabular-nums">{item.archived_at}</span>
                          </div>
                          {item.feedback_summary && (
                            <div className="truncate text-foreground/90" title={item.feedback_summary}>
                              修改建议：{item.feedback_summary}
                            </div>
                          )}
                          <div className="truncate text-foreground" title={docsLabel}>
                            原附件：{docsLabel}
                          </div>
                          <div className="flex flex-wrap gap-3 text-muted-foreground tabular-nums">
                            <span>评分项：{rowsCount} 条（{formatScore(Number(totalScore) || 0)} 分）</span>
                            <span>维度：{item.summary?.dimensions_count ?? 0} 个</span>
                            <span>风险：{item.summary?.risks_count ?? 0} 条</span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {canRestore && (
                            isConfirmingThis ? (
                              <>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  type="button"
                                  disabled={Boolean(restoringHistoryId) || loading || refineLoading}
                                  onClick={() => void handleRestoreHistory(item)}
                                >
                                  {isRestoringThis ? (
                                    <Spinner className="size-3.5" aria-hidden="true" />
                                  ) : (
                                    <RotateCcw />
                                  )}
                                  <span>确认回退</span>
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  disabled={isRestoringThis}
                                  onClick={() => setConfirmRestoreHistoryId(null)}
                                >
                                  <span>取消</span>
                                </Button>
                              </>
                            ) : (
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                disabled={Boolean(restoringHistoryId) || loading || refineLoading}
                                onClick={() => setConfirmRestoreHistoryId(item.id)}
                              >
                                <RotateCcw />
                                <span>一键回退</span>
                              </Button>
                            )
                          )}
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => setViewingHistoryEntry(item)}
                          >
                            <Eye />
                            <span>{canRestore ? '查看详情' : '只读查看'}</span>
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CollapsibleContent>
            </Collapsible>
          );
        })()}

        {!resultWorkbenchActive && renderFeedback('bottom')}
      </CardContent>
      </Card>

      <Dialog
        open={Boolean(viewingHistoryEntry)}
        onOpenChange={(next) => {
          if (!next) setViewingHistoryEntry(null);
        }}
      >
        {viewingHistoryEntry && (() => {
          const histMatrix = normalizeScoringMatrix(viewingHistoryEntry.analysis?.scoring_matrix);
          const histRisks = normalizeRiskFlags(viewingHistoryEntry.analysis?.risk_flags);
          const histCanRestore = isHistorySnapshotRestorable(
            viewingHistoryEntry,
            currentTenderVersion,
            documents.length > 0,
          );
          const isRestoringThis = restoringHistoryId === viewingHistoryEntry.id;
          return (
            <DialogContent
              size="xl"
              closeLabel="关闭历史快照"
              className="md:w-[min(920px,94vw)] md:max-h-[85dvh]"
            >
              <DialogHeader>
                <DialogTitle className="flex min-w-0 flex-wrap items-center gap-2">
                  <Clock className="size-5 shrink-0 text-muted-foreground" />
                  <span>{histCanRestore ? '历史归档解读快照（同版本可回退）' : '历史归档解读快照（只读）'}</span>
                  <Badge variant={histCanRestore ? 'success' : 'warning'} className="font-mono">
                    {viewingHistoryEntry.tender_version}
                  </Badge>
                </DialogTitle>
              </DialogHeader>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-muted/50 px-4 py-2.5 text-xs text-muted-foreground md:px-5">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <Badge variant="neutral">
                    {viewingHistoryEntry.reason_label || viewingHistoryEntry.reason}
                  </Badge>
                  <span className="tabular-nums">归档时间：{viewingHistoryEntry.archived_at}</span>
                  {viewingHistoryEntry.document_names && viewingHistoryEntry.document_names.length > 0 && (
                    <span className="truncate">
                      原附件：{viewingHistoryEntry.document_names.join('、')}
                    </span>
                  )}
                </div>
                {histCanRestore && (
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={Boolean(restoringHistoryId) || loading || refineLoading}
                    onClick={() => void handleRestoreHistory(viewingHistoryEntry)}
                  >
                    {isRestoringThis ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <RotateCcw />
                    )}
                    <span>恢复为当前解读</span>
                  </Button>
                )}
              </div>
              <DialogBody className="space-y-4">
                {viewingHistoryEntry.feedback_summary && (
                  <Alert variant="info">
                    <SlidersHorizontal />
                    <AlertDescription>
                      触发备份的修改建议：{viewingHistoryEntry.feedback_summary}
                    </AlertDescription>
                  </Alert>
                )}
                {histCanRestore ? (
                  <Alert variant="info">
                    <RotateCcw />
                    <AlertDescription>
                      该快照与当前招标附件版本一致，可一键恢复为当前生效解读结果（恢复前会自动备份当前版本）。
                    </AlertDescription>
                  </Alert>
                ) : (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertDescription>
                      此记录属于已失效的历史附件版本，仅支持只读查阅，禁止恢复且不会参与当前投标大纲、正文生成与评分覆盖核验。
                    </AlertDescription>
                  </Alert>
                )}

                {histMatrix && histMatrix.rows.length > 0 ? (
                  <div>
                    <div className="mb-2 flex items-center justify-between text-sm font-semibold text-foreground">
                      <span>归档评分矩阵（共 {histMatrix.rows.length} 项）</span>
                      <span className="tabular-nums">总分 {formatScore(histMatrix.total_score)} 分</span>
                    </div>
                    <div className="overflow-x-auto rounded-md border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-16">序号</TableHead>
                            <TableHead className="w-28">分类</TableHead>
                            <TableHead>评分项</TableHead>
                            <TableHead className="w-20 text-right">分值</TableHead>
                            <TableHead>评分标准</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {histMatrix.rows.map((row, idx) => (
                            <TableRow key={`${row.seq ?? idx}-${row.item}`}>
                              <TableCell className="tabular-nums">{row.seq ?? idx + 1}</TableCell>
                              <TableCell>{row.category}</TableCell>
                              <TableCell className="font-medium">{row.item}</TableCell>
                              <TableCell className="text-right tabular-nums">{formatScore(row.score)}</TableCell>
                              <TableCell className="whitespace-pre-wrap text-xs text-muted-foreground">
                                {row.criteria || '—'}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">该历史快照中未包含评分矩阵记录。</p>
                )}

                {histRisks && histRisks.risks && histRisks.risks.length > 0 && (
                  <div>
                    <div className="mb-2 text-sm font-semibold text-foreground">
                      归档风险预警（共 {histRisks.risks.length} 条）
                    </div>
                    <div className="space-y-1.5">
                      {histRisks.risks.map((risk, idx) => (
                        <div key={risk.id || idx} className="rounded-md border bg-muted/30 px-3 py-2 text-xs">
                          <div className="font-medium text-foreground">
                            {risk.title || risk.category || '风险条款'}
                          </div>
                          {risk.content && (
                            <div className="mt-0.5 text-muted-foreground">{risk.content}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </DialogBody>
            </DialogContent>
          );
        })()}
      </Dialog>

      <Dialog
        open={Boolean(previewDoc)}
        onOpenChange={(next) => {
          if (!next) setPreviewDoc(null);
        }}
      >
        {previewDoc && (
          <DialogContent
            size="xl"
            closeLabel="关闭预览"
            className="md:w-[min(900px,94vw)] md:max-h-[85dvh]"
          >
            <DialogHeader>
              <DialogTitle className="flex min-w-0 items-center gap-2">
                <FileText className="size-5 shrink-0 text-primary" />
                <span className="sr-only">预览：</span>
                <span className="truncate" title={previewDoc.name}>
                  {previewDoc.name}
                </span>
              </DialogTitle>
            </DialogHeader>
            {(() => {
              const metaEntries = formatDocMetadataEntries(previewDoc.metadata);
              const pageCountBadge = formatPageCountLabel(previewDoc.pageCount);
              const hasTopBar =
                metaEntries.length > 0 ||
                Boolean(pageCountBadge) ||
                Boolean(previewDoc.totalLength) ||
                Boolean(previewDoc.targetPage);
              if (!hasTopBar) return null;
              return (
                <div
                  className="flex shrink-0 flex-wrap gap-2 border-b bg-muted/50 px-4 py-2.5 md:px-5"
                >
                  {previewDoc.targetPage && (
                    <Badge variant="primary" className="tabular-nums">
                      定位至第 {previewDoc.targetPage} 页
                    </Badge>
                  )}
                  {pageCountBadge && (
                    <Badge variant="neutral" className="tabular-nums">
                      页数：{pageCountBadge}
                    </Badge>
                  )}
                  {typeof previewDoc.totalLength === 'number' && previewDoc.totalLength > 0 && (
                    <Badge variant="neutral" className="tabular-nums">
                      字符数：{previewDoc.totalLength.toLocaleString()}
                    </Badge>
                  )}
                  {metaEntries.map((item) => (
                    <Badge variant="neutral" key={item.key} title={`${item.label}：${item.value}`}>
                      <span className="min-w-0 truncate">
                        {item.label}：{item.value}
                      </span>
                    </Badge>
                  ))}
                </div>
              );
            })()}
            <DialogBody>
              <pre
                ref={previewPreRef}
                className="m-0 font-sans text-sm leading-relaxed whitespace-pre-wrap break-words text-body"
              >
                {previewDoc.content}
              </pre>
            </DialogBody>
          </DialogContent>
        )}
      </Dialog>

      <Sheet
        open={assistantDrawerOpen}
        onOpenChange={(next) => {
          setAssistantDrawerOpen(next);
          if (!next) {
            setConfirmClearQa(false);
          }
        }}
      >
        <SheetContent
          side="right"
          size="lg"
          closeLabel="关闭招标解读交互助手"
          dismissible={!refineLoading && !qaAsking}
        >
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <Sparkles className="size-4.5 shrink-0 text-primary" />
              <span>招标解读交互助手</span>
              {currentTenderVersion && (
                <Badge variant="neutral" className="font-mono text-[11px]">
                  {currentTenderVersion}
                </Badge>
              )}
            </SheetTitle>
            <SheetDescription>
              按建议定向微调当前解读结果，或直接针对招标文件原文发起多轮追问核对。
            </SheetDescription>
            <div className="mt-2.5">
              <Tabs
                value={assistantDrawerTab}
                onValueChange={(v) => {
                  const nextTab = v as AssistantDrawerTab;
                  if (nextTab === 'qa' && !hasInterpretResult) return;
                  setAssistantDrawerTab(nextTab);
                  if (nextTab === 'qa' && selectedProjectId) {
                    void loadQaHistory(selectedProjectId);
                  } else if (nextTab === 'refine' && selectedProjectId) {
                    void loadAnalysisHistory(selectedProjectId);
                  }
                }}
              >
                <TabsList aria-label="交互助手模式切换" className="w-full">
                  <TabsTrigger value="refine" className="flex-1">
                    <SlidersHorizontal />
                    <span>按建议补充/重解</span>
                  </TabsTrigger>
                  <TabsTrigger value="qa" className="flex-1" disabled={!hasInterpretResult}>
                    <MessageSquareText />
                    <span>向招标文件提问</span>
                    {qaHistory.length > 0 && <TabsCount>{qaHistory.length}</TabsCount>}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </SheetHeader>

          {assistantDrawerTab === 'refine' ? (
            <>
              <SheetBody className="space-y-4">
                {!hasInterpretResult && (
                  <Alert variant="warning">
                    <AlertTriangle />
                    <AlertDescription>
                      请先完成一次全量 AI 解读后再使用定向补充或向招标文件提问。
                    </AlertDescription>
                  </Alert>
                )}

                {refineError && (
                  <Alert variant="danger" role="alert">
                    <AlertCircle />
                    <AlertDescription>{refineError}</AlertDescription>
                  </Alert>
                )}

                {refineSummary && !refineLoading && (
                  <Alert variant="success">
                    <CheckCircle2 />
                    <AlertTitle>定向补充/修正已完成</AlertTitle>
                    <AlertDescription className="space-y-1.5">
                      <div>{refineSummary}</div>
                      {refineUpdatedDims.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {refineUpdatedDims.map((dimId) => (
                            <Badge key={dimId} variant="success">
                              已更新：{DIMENSION_META[dimId]?.label || dimId}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {refineLoading && taskInfo && (
                  <Alert variant="info" layout="stacked" className="px-3.5 py-3">
                    <AlertHeader className="flex-nowrap">
                      <AlertTitle>
                        <Spinner className="size-3.5" aria-hidden="true" />
                        <span>{taskInfo.message || '正在按修改建议定向补充/修正...'}</span>
                      </AlertTitle>
                      <div className="inline-flex shrink-0 items-center gap-2">
                        <span className="text-xs font-semibold tabular-nums">
                          {Math.round((taskInfo.progress || 0) * 100)}%
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void handleCancelTask()}
                          disabled={cancellingTask}
                          className="h-6 px-2 py-0 text-xs"
                        >
                          <StopCircle />
                          <span>{cancellingTask ? '取消中...' : '取消'}</span>
                        </Button>
                      </div>
                    </AlertHeader>
                    <Progress
                      aria-label="定向补充任务进度"
                      value={Math.round((taskInfo.progress || 0) * 100)}
                      size="sm"
                    />
                  </Alert>
                )}

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-foreground">常用快捷修改建议</div>
                  <div className="flex flex-wrap gap-1.5">
                    {REFINE_QUICK_PROMPTS.map((chip) => (
                      <Button
                        key={chip.label}
                        type="button"
                        variant="chip"
                        size="sm"
                        disabled={refineLoading}
                        onClick={() =>
                          setRefineFeedback((prev) =>
                            prev.trim() ? `${prev.trim()}\n${chip.prompt}` : chip.prompt,
                          )
                        }
                        className="h-auto rounded-full px-2.5 py-1 text-xs font-normal"
                      >
                        <Sparkles className="size-3 text-primary" />
                        <span>{chip.label}</span>
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      关注维度（可选，不选则按建议自动识别）
                    </span>
                    {refineFocusDims.length > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs text-muted-foreground"
                        disabled={refineLoading}
                        onClick={() => setRefineFocusDims([])}
                      >
                        清空选择
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {REFINE_FOCUS_OPTIONS.map((opt) => {
                      const active = refineFocusDims.includes(opt.id);
                      return (
                        <Button
                          key={opt.id}
                          type="button"
                          variant={active ? 'soft' : 'chip'}
                          size="sm"
                          disabled={refineLoading}
                          aria-pressed={active}
                          onClick={() => toggleRefineFocusDim(opt.id)}
                          className={cn(
                            'h-7 px-2.5 text-xs',
                            active && 'border-primary font-semibold text-primary',
                          )}
                        >
                          {opt.label}
                        </Button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="interpret-refine-feedback" className="text-xs font-semibold text-foreground">
                    修改意见 / 补充解读要求
                  </label>
                  <Textarea
                    id="interpret-refine-feedback"
                    rows={4}
                    value={refineFeedback}
                    disabled={refineLoading || !hasInterpretResult}
                    onChange={(e) => setRefineFeedback(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        (e.metaKey || e.ctrlKey) &&
                        e.key === 'Enter' &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        void handleRefineSubmit();
                      }
                    }}
                    placeholder="例如：按意见重点重新梳理第四章业绩加分要求，并补充合同质保期起算方式与违约责任..."
                  />
                  <p className="m-0 text-xs text-muted-foreground">
                    系统将保留您未提及的已有正确维度，先自动备份修改前快照至历史记录，再基于招标原文增量更新对应维度与评分矩阵（支持 Ctrl/Cmd + Enter 提交）。
                  </p>
                </div>

                {(() => {
                  const sameVerSnapshots = analysisHistory.filter((item) =>
                    isHistorySnapshotRestorable(item, currentTenderVersion, documents.length > 0),
                  );
                  if (sameVerSnapshots.length === 0) return null;
                  return (
                    <div className="space-y-2 border-t pt-3.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-foreground">
                          同附件版本历史快照（支持一键回退 · {sameVerSnapshots.length} 条）
                        </span>
                      </div>
                      <div className="space-y-2">
                        {sameVerSnapshots.slice(0, 5).map((item) => {
                          const isRestoringThis = restoringHistoryId === item.id;
                          const isConfirmingThis = confirmRestoreHistoryId === item.id;
                          return (
                            <div
                              key={item.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <Badge variant="neutral">{item.reason_label || item.reason}</Badge>
                                  <span className="text-muted-foreground tabular-nums">{item.archived_at}</span>
                                </div>
                                {item.feedback_summary && (
                                  <div className="truncate text-foreground/90" title={item.feedback_summary}>
                                    建议：{item.feedback_summary}
                                  </div>
                                )}
                                <div className="text-muted-foreground tabular-nums">
                                  评分 {item.summary?.scoring_rows_count ?? 0} 项（
                                  {formatScore(Number(item.summary?.scoring_total_score ?? 0))} 分）· 维度{' '}
                                  {item.summary?.dimensions_count ?? 0} 个
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {isConfirmingThis ? (
                                  <>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="primary"
                                      disabled={Boolean(restoringHistoryId) || refineLoading}
                                      onClick={() => void handleRestoreHistory(item)}
                                    >
                                      {isRestoringThis ? (
                                        <Spinner className="size-3.5" aria-hidden="true" />
                                      ) : (
                                        <RotateCcw />
                                      )}
                                      <span>确认回退</span>
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      disabled={isRestoringThis}
                                      onClick={() => setConfirmRestoreHistoryId(null)}
                                    >
                                      <span>取消</span>
                                    </Button>
                                  </>
                                ) : (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    disabled={Boolean(restoringHistoryId) || refineLoading}
                                    onClick={() => setConfirmRestoreHistoryId(item.id)}
                                  >
                                    <RotateCcw />
                                    <span>一键回退</span>
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </SheetBody>

              <SheetFooter>
                <span className="text-xs text-muted-foreground">
                  仅修改建议涉及部分，未提及维度自动保留
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={refineLoading}
                    onClick={() => setAssistantDrawerOpen(false)}
                  >
                    关闭
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={!hasInterpretResult || !refineFeedback.trim() || refineLoading || loading}
                    onClick={() => void handleRefineSubmit()}
                  >
                    {refineLoading ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <SlidersHorizontal />
                    )}
                    <span>{refineLoading ? '定向补充中...' : '提交定向补充/重解'}</span>
                  </Button>
                </div>
              </SheetFooter>
            </>
          ) : (
            <>
              <SheetBody className="flex flex-col gap-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  <span>
                    基于当前 {documents.filter((d) => d.parsed).length} 份已解析招标原文回答；原文未提及将明确提示。
                  </span>
                  {qaHistory.length > 0 && (
                    confirmClearQa ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          disabled={qaClearing}
                          onClick={() => void handleClearQaHistory()}
                          className="h-6 px-2 text-xs"
                        >
                          {qaClearing ? <Spinner className="size-3" aria-hidden="true" /> : <Trash2 />}
                          <span>确认清空</span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={qaClearing}
                          onClick={() => setConfirmClearQa(false)}
                          className="h-6 px-2 text-xs"
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={qaAsking || qaClearing}
                        onClick={() => setConfirmClearQa(true)}
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                        <span>清空当前会话</span>
                      </Button>
                    )
                  )}
                </div>

                {qaError && (
                  <Alert variant="danger" role="alert">
                    <AlertCircle />
                    <AlertDescription>{qaError}</AlertDescription>
                  </Alert>
                )}

                {qaLoadingHistory && qaHistory.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                    <Spinner className="size-4" aria-hidden="true" />
                    <span>正在加载当前版本问答记录...</span>
                  </div>
                ) : qaHistory.length === 0 ? (
                  <div className="space-y-3 rounded-md border border-dashed bg-muted/20 p-4">
                    <div className="text-xs font-semibold text-foreground">
                      快速追问示例（点击直接向招标文件提问）
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {QA_QUICK_QUESTIONS.map((q) => (
                        <Button
                          key={q}
                          type="button"
                          variant="chip"
                          size="sm"
                          disabled={!hasInterpretResult || qaAsking || parsedDocCount === 0}
                          onClick={() => void handleAskTender(q)}
                          className="h-auto rounded-full px-3 py-1 text-left text-xs font-normal whitespace-normal"
                        >
                          <MessageSquareText className="size-3 shrink-0 text-primary" />
                          <span>{q}</span>
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {qaHistory.map((turn) => {
                      const citations = Array.isArray(turn.citations) ? turn.citations : [];
                      const verifiedCount = citations.filter((c) => c.verified).length;
                      return (
                        <div key={turn.id} className="space-y-2">
                          <div className="flex justify-end">
                            <div className="max-w-[85%] rounded-lg bg-primary px-3.5 py-2 text-sm leading-relaxed text-primary-foreground shadow-xs">
                              {turn.question}
                            </div>
                          </div>

                          <div className="rounded-lg border bg-card p-3.5 shadow-xs space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                <FileSearch className="size-3.5 text-primary" />
                                <span>招标原文回答</span>
                                {turn.not_mentioned && (
                                  <Badge variant="warning">招标文件未提及</Badge>
                                )}
                              </div>
                              {turn.created_at && (
                                <span className="text-[11px] text-muted-foreground tabular-nums">
                                  {turn.created_at}
                                </span>
                              )}
                            </div>

                            <div className="text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
                              {turn.answer}
                            </div>

                            {citations.length > 0 && (
                              <Collapsible className="rounded-md border bg-muted/35 px-2.5 py-1.5">
                                <CollapsibleTrigger asChild>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    className="h-auto min-h-7 w-full justify-between px-1 py-0.5 text-xs font-medium text-foreground hover:not-disabled:bg-muted [&[data-state=open]>span>svg]:rotate-90"
                                  >
                                    <span className="inline-flex items-center gap-1.5">
                                      <ChevronRight className="size-3.5 transition-transform" />
                                      <Quote className="size-3.5 text-muted-foreground" />
                                      <span>招标原文引用片段（{citations.length} 条）</span>
                                    </span>
                                    <Badge
                                      variant={verifiedCount === citations.length ? 'success' : 'warning'}
                                      className="tabular-nums"
                                    >
                                      原文核验 {verifiedCount}/{citations.length}
                                    </Badge>
                                  </Button>
                                </CollapsibleTrigger>
                                <CollapsibleContent>
                                  <div className="mt-2 space-y-2 border-t pt-2">
                                    {citations.map((cit, cIdx) => (
                                      <div
                                        key={`${turn.id}-cit-${cIdx}`}
                                        className="rounded-md border bg-card px-2.5 py-2 text-xs space-y-1"
                                      >
                                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                                          <span className="font-medium text-foreground">
                                            {cit.section_or_doc || '招标文件原文'}
                                            {cit.page ? ` · 第 ${cit.page} 页` : ''}
                                            {cit.line_start ? ` · 第 ${cit.line_start} 行` : ''}
                                          </span>
                                          {cit.verified ? (
                                            <Badge variant="success">
                                              <CheckCircle2 className="size-3" />
                                              <span>原文已核验</span>
                                            </Badge>
                                          ) : (
                                            <Badge variant="warning">
                                              <AlertTriangle className="size-3" />
                                              <span>未完全匹配原文</span>
                                            </Badge>
                                          )}
                                        </div>
                                        <blockquote className="m-0 border-l-2 border-primary/40 pl-2.5 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                                          {cit.quote}
                                        </blockquote>
                                      </div>
                                    ))}
                                  </div>
                                </CollapsibleContent>
                              </Collapsible>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {qaAsking && (
                      <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3.5 py-2.5 text-xs text-muted-foreground">
                        <Spinner className="size-3.5" aria-hidden="true" />
                        <span>正在检索招标文件相关段落并核验原文引用...</span>
                      </div>
                    )}
                    <div ref={qaEndRef} />
                  </div>
                )}
              </SheetBody>

              <SheetFooter className="flex-col items-stretch gap-2">
                <div className="flex items-end gap-2">
                  <Textarea
                    rows={2}
                    value={qaInput}
                    disabled={!hasInterpretResult || qaAsking || parsedDocCount === 0}
                    onChange={(e) => setQaInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        void handleAskTender();
                      }
                    }}
                    placeholder={
                      !hasInterpretResult
                        ? '请先完成一次全量 AI 解读后再向招标文件提问'
                        : parsedDocCount === 0
                          ? '请先完成招标文件解析后再提问'
                          : '输入要核对的具体条款，如：是否接受联合体？质保期从哪天起算？（Enter 发送，Shift+Enter 换行）'
                    }
                    className="min-h-14 flex-1 resize-none"
                  />
                  <Button
                    type="button"
                    variant="primary"
                    disabled={!hasInterpretResult || qaAsking || !qaInput.trim() || parsedDocCount === 0}
                    onClick={() => void handleAskTender()}
                    className="shrink-0"
                  >
                    {qaAsking ? <Spinner className="size-3.5" aria-hidden="true" /> : <Send />}
                    <span>{qaAsking ? '查询中...' : '提问'}</span>
                  </Button>
                </div>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>
    </PageContainer>
  );
}
