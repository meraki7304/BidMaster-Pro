import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import {
  Download,
  FileText,
  Archive,
  CheckCircle2,
  Clock,
  AlertTriangle,
  PenTool,
  ShieldCheck,
  ShieldAlert,
  Settings,
  ArrowRight,
  RefreshCw,
  BookOpen,
  Save,
  FileCheck2,
  Stamp,
  X,
  ChevronDown,
  ChevronRight,
  Building2,
  Sparkles,
  EyeOff,
  Lock,
  Upload,
  Layers,
  Database,
  MapPin,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import api, {
  generateApi,
  formatApi,
  checkApi,
  projectApi,
  tasksApi,
  projectCompanyApi,
  getApiErrorMessage,
  getBlobApiErrorMessage,
  getDefaultWatermarkText,
  applyProfileToCover,
  buildKnowledgeJumpRoute,
  isSensitivePlaceholderKey,
  isExpiredCertGateBlocking,
  CERT_SLOT_LABELS,
  type BackgroundTaskResponse,
  type ChapterInfo,
  type BidCoverConfig,
  type CompanyProfileSummary,
  type ExportReadinessReport,
  type ExportVolumeGroup,
  type ExportVolumesPayload,
  type ExportVolumesResponse,
  type PendingManualItem,
  type PlanVolumesPayload,
  type PlanVolumesResponse,
  type SaveVolumePlanPayload,
  type VolumePlanContextResponse,
  type VolumePlanTemplateRecommendation,
} from '@/services/api';
import { useAppStore } from '@/stores/appStore';
import { useTaskStore } from '@/stores/taskStore';
import { hasPermission } from '@/utils/permissions';
import { getProjectWorkflowState } from '@/utils/workflow';
import StepHeader from '@/components/common/StepHeader';
import Tooltip, { InfoTip } from '@/components/common/Tooltip';
import PageContainer from '@/components/common/PageContainer';
import SectionHeader from '@/components/common/SectionHeader';
import { Alert, AlertAction, AlertDescription, AlertHeader, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Field, FieldLabel, FieldTitle } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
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
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TabsCount } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import type { Tone } from '@/lib/tone';
import { cn } from '@/lib/utils';

const DEFAULT_TEMPLATE_NAME = '通用标准标书';
const BUILTIN_TEMPLATE_NAMES = [
  '通用标准标书',
  '政府采购标书',
  '部队采购标书',
  '工程建设标书',
  '技术标暗标',
  '信息化现代标书',
];

const DEFAULT_COVER_CONFIG: BidCoverConfig = {
  bidder_name: '',
  legal_rep: '',
  authorized_rep: '',
  project_code: '',
  lot_no: '',
  bid_date: '',
  copy_type: '正本',
};

interface FormatCheckResultState {
  template: string;
  compliance_rate: number;
  total_issues: number;
  font_issues: number;
  size_issues: number;
  indent_issues: number;
  margin_issues: number;
  issues: Array<{ type: string; expected: string; actual: string; text_preview?: string; detail?: string }>;
}

interface ExportTaskProgressState {
  taskId: string;
  progress: number;
  message: string;
  elapsedSeconds: number;
  exportType?: 'docx' | 'pdf' | 'package';
}

interface ReadyExportDownloadState {
  taskId: string;
  projectId: string;
  exportType: 'docx' | 'pdf' | 'package';
  filename: string;
  isDraft?: boolean;
  exportId?: string;
  fromBackground?: boolean;
  /** 已触发浏览器下载的文件大小（KB），下载入口据此就地显示结果，不再另起成功条 */
  downloadedKb?: number;
}

interface UnreadyChapterItem {
  chapter_id: string;
  title: string;
  status: string;
  has_content?: boolean;
  word_count?: number;
  reason_code?: string;
  reason: string;
}

interface ExtendedDarkBidLeak {
  source?: string;
  chapter_id?: string;
  chapter_title: string;
  location?: string;
  field_label: string;
  matched_text?: string;
  hit_count: number;
  snippet?: string;
}

interface ExtendedExportReadinessReport extends Omit<ExportReadinessReport, 'dark_bid_guard'> {
  export_version?: string;
  can_formal_export?: boolean;
  can_draft_export?: boolean;
  completed_chapters?: number;
  total_chapters?: number;
  progress_ratio?: string;
  partial_chapters_count?: number;
  empty_chapters_count?: number;
  unready_chapters?: UnreadyChapterItem[];
  blocking_reasons?: string[];
  dark_bid_guard?: {
    active: boolean;
    blocked_placeholder_count: number;
    blocked_cert_count: number;
    literal_leaks: ExtendedDarkBidLeak[];
    blocking?: boolean;
    export_version?: string;
  };
}

interface VolumeMissingItem {
  volume_index: number;
  chapter_id?: string;
  volume_title: string;
  format: string;
  reason: string;
}

interface ExtendedExportVolumeItem {
  volume_index: number;
  chapter_id: string;
  title: string;
  docx_path: string;
  docx_download_url?: string;
  filename: string;
  pdf_path?: string | null;
  pdf_filename?: string | null;
  pdf_download_url?: string | null;
  requested_formats?: string[];
  actual_formats?: string[];
  missing_formats?: string[];
  pdf_status?: 'not_requested' | 'completed' | 'failed' | string;
  pdf_error?: string | null;
  sub_section_count: number;
  word_count: number;
  chapter_ids?: string[];
  chapter_titles?: string[];
  chapter_count?: number;
}

export interface ExtendedExportVolumesResponse extends Omit<ExportVolumesResponse, 'volumes'> {
  export_id?: string;
  export_version?: string;
  is_draft?: boolean;
  include_pdf?: boolean;
  status?: 'completed' | 'partial' | string;
  all_completed?: boolean;
  download_url?: string;
  missing_items?: VolumeMissingItem[];
  warnings?: string[];
  volumes: ExtendedExportVolumeItem[];
}

export function buildDarkBidLeakJumpRoute(leak: {
  chapter_id?: string;
  chapter_title?: string;
  field_label?: string;
  matched_text?: string;
  location?: string;
}): string {
  const params = new URLSearchParams();
  params.set('tab', 'generate');
  const chapterId = String(leak.chapter_id || '').trim();
  const chapterTitle = String(leak.chapter_title || '').trim();
  const matchedText = String(leak.matched_text || '').trim();
  const fieldLabel = String(leak.field_label || '企业敏感身份信息').trim();
  if (chapterId) {
    params.set('chapterId', chapterId);
  } else if (chapterTitle) {
    params.set('chapterTitle', chapterTitle);
  }
  if (matchedText) {
    params.set('highlight', matchedText);
  }
  params.set('drawer', 'revision');
  const instruction = matchedText
    ? `请对暗标明文泄密项「${fieldLabel}」（命中内容：「${matchedText}」）进行彻底脱敏修改，删除或替换为中性泛化表述（如“本单位”“本项目团队”），确保不含任何企业名称、人名、联系方式或可识别身份信息。`
    : `请对暗标明文泄密项「${fieldLabel}」进行彻底脱敏修改，删除或替换为中性泛化表述（如“本单位”“本项目团队”），确保不含任何企业敏感身份信息。`;
  params.set('revision', instruction);
  return `/generate?${params.toString()}`;
}

export function buildUnreadyChapterJumpRoute(item: {
  chapter_id?: string;
  title?: string;
}): string {
  const params = new URLSearchParams();
  params.set('tab', 'generate');
  const chapterId = String(item.chapter_id || '').trim();
  const title = String(item.title || '').trim();
  if (chapterId) {
    params.set('chapterId', chapterId);
  } else if (title) {
    params.set('chapterTitle', title);
  }
  return `/generate?${params.toString()}`;
}

export function isVolumeExportPartial(res: ExtendedExportVolumesResponse | null | undefined): boolean {
  if (!res) return false;
  if (res.all_completed === false || res.status === 'partial') return true;
  if (Array.isArray(res.missing_items) && res.missing_items.length > 0) return true;
  return (res.volumes || []).some(
    (v) =>
      v.pdf_status === 'failed' ||
      (Array.isArray(v.missing_formats) && v.missing_formats.length > 0),
  );
}

function resolveExportDownloadPathForApi(downloadUrl: string): string {
  const trimmed = String(downloadUrl || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/^\/api(?=\/)/, '');
}

export type VolumePlanOrigin = 'none' | 'ai' | 'custom';

export interface EditableVolumeGroup {
  id: string;
  title: string;
  chapterIds: string[];
  reason?: string;
}

const VOLUME_UNASSIGNED_SELECT_VALUE = '__unassigned__';
const AI_VOLUME_COUNT_AUTO = 'auto';

const AI_VOLUME_INITIAL_QUICK_PROMPTS: Array<{
  label: string;
  instruction: string;
  targetCount: string;
  runImmediately?: boolean;
}> = [
  {
    label: '按招标要求自动分册',
    instruction: '',
    targetCount: AI_VOLUME_COUNT_AUTO,
    runImmediately: true,
  },
  {
    label: '拆成3册（资格/商务技术/价格）',
    instruction: '分成3册：资格文件、商务技术文件、价格文件',
    targetCount: '3',
  },
  {
    label: '拆成4册（资格/商务/技术/报价）',
    instruction: '分成4册：第一册资格文件、第二册商务文件、第三册技术方案、第四册报价文件',
    targetCount: '4',
  },
  {
    label: '技术暗标单独立册',
    instruction: '把技术方案、实施方案与售后运维等技术相关章节单独拆成1册（技术标暗标，分册标题不含企业名称），其余资格、商务和报价章节另成一册',
    targetCount: '2',
  },
  {
    label: '报价单独成册',
    instruction: '把报价、价格、费用及开标一览表相关章节单独拆分为价格文件一册，其余章节按合理逻辑合并或分册',
    targetCount: AI_VOLUME_COUNT_AUTO,
  },
];

const AI_VOLUME_REFINE_QUICK_PROMPTS: Array<{
  label: string;
  instruction: string;
}> = [
  {
    label: '按招标要求再核对优化',
    instruction: '请对照招标文件分册与装订要求重新核对当前分册方案，修正不合理的章节归属与分册命名',
  },
  {
    label: '报价单独拆成一册',
    instruction: '保持其他分册尽量不变，把所有报价、价格、费用、开标一览表相关章节单独拆成「价格文件」一册',
  },
  {
    label: '技术与售后合并成一册',
    instruction: '保持其他分册尽量不变，将技术方案、实施方案与售后服务相关章节合并到同一个技术分册中',
  },
  {
    label: '资格与商务合并成一册',
    instruction: '保持其他分册尽量不变，将资格审查与商务响应相关章节合并为「商务资格文件」一册',
  },
];

export function buildExportVolumeGroupsPayload(
  groups: EditableVolumeGroup[],
): ExportVolumeGroup[] | undefined {
  const nonEmpty = groups
    .map((g) => ({
      title: g.title.trim(),
      chapter_ids: g.chapterIds.filter(Boolean),
    }))
    .filter((g) => g.chapter_ids.length > 0)
    .map((g, idx) => ({
      title: g.title || `第${idx + 1}分册`,
      chapter_ids: g.chapter_ids,
    }));
  return nonEmpty.length > 0 ? nonEmpty : undefined;
}

function formatVolumeSavedTime(iso?: string): string {
  const raw = String(iso || '').trim();
  if (!raw) return '';
  const m = raw.match(/(\d{2}-\d{2})[T\s](\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return raw.slice(0, 16);
}

interface ExportProjectSnapshot {
  formatChecking?: boolean;
  formatCheckProgress?: ExportTaskProgressState | null;
  formatCheckError?: string;
  formatCheckResult?: FormatCheckResultState | null;
  exportingType?: 'docx' | 'pdf' | 'zip' | null;
  exportTaskProgress?: ExportTaskProgressState | null;
  readyExportDownload?: ReadyExportDownloadState | null;
  exportMsg?: { type: 'success' | 'error'; text: string } | null;
  coverSaving?: boolean;
  coverMsg?: { type: 'success' | 'error'; text: string } | null;
  markingCompleted?: boolean;
  volumeExporting?: boolean;
  volumeExportProgress?: ExportTaskProgressState | null;
  volumeIncludePdf?: boolean;
  volumeExportResult?: ExtendedExportVolumesResponse | null;
  volumeExportError?: string;
  volumeGroups?: EditableVolumeGroup[];
  volumeGroupHistory?: EditableVolumeGroup[][];
  volumePlanOrigin?: VolumePlanOrigin;
  volumePlanSavedAt?: string;
  aiVolumeInstruction?: string;
  aiVolumeTargetCount?: string;
  aiVolumePlanning?: boolean;
  aiVolumePlanProgress?: ExportTaskProgressState | null;
  aiVolumePlanSummary?: string;
  aiVolumePlanIsRefinement?: boolean;
  aiVolumePlanAppliedTender?: boolean;
  aiVolumePlanAppliedUser?: boolean;
  aiVolumePlanWarnings?: string[];
  aiTemplateRecommendation?: VolumePlanTemplateRecommendation | null;
}

function mapExportTypeToKind(raw: unknown): 'docx' | 'pdf' | 'zip' {
  const v = String(raw || '').toLowerCase();
  if (v === 'pdf') return 'pdf';
  if (v === 'package' || v === 'zip') return 'zip';
  return 'docx';
}

function mapKindToExportType(kind: 'docx' | 'pdf' | 'zip'): 'docx' | 'pdf' | 'package' {
  if (kind === 'zip') return 'package';
  return kind;
}

function parseFormatCheckResultPayload(
  raw: Record<string, unknown>,
  fallbackTemplate: string,
): FormatCheckResultState {
  const d = (raw.data && typeof raw.data === 'object' ? raw.data : raw) as Record<string, unknown>;
  return {
    template: String(raw.template || fallbackTemplate || DEFAULT_TEMPLATE_NAME),
    compliance_rate: Number(d.compliance_rate ?? 0),
    total_issues: Number(d.total_issues ?? 0),
    font_issues: Number(d.font_issues ?? 0),
    size_issues: Number(d.size_issues ?? 0),
    indent_issues: Number(d.indent_issues ?? 0),
    margin_issues: Number(d.margin_issues ?? 0),
    issues: Array.isArray(d.issues)
      ? (d.issues as Array<{ type: string; expected: string; actual: string; text_preview?: string; detail?: string }>)
      : [],
  };
}

function getExportSnapshotKey(projectId: string): string {
  return projectId ? `export:${projectId}` : '';
}

function isChapterPartial(ch: ChapterInfo): boolean {
  return String(ch.status || '').toLowerCase() === 'partial';
}

function isChapterGenerated(ch: ChapterInfo): boolean {
  const st = String(ch.status || '').toLowerCase();
  if (st !== 'generated' && st !== 'done' && st !== 'completed') return false;
  return (ch.word_count || 0) > 0;
}

function hasChapterDraftContent(ch: ChapterInfo): boolean {
  return (ch.word_count || 0) > 0;
}

interface TemplateCardOption {
  value: string;
  title: string;
  tag: string;
  desc: string;
}

export default function ExportPage() {
  const navigate = useNavigate();
  const { currentProjectId, projects, user, authRequired, setCurrentProject, refreshProjects } = useAppStore();
  const canManageTemplates = hasPermission(user, 'format.template', authRequired);
  const canWriteCompany = hasPermission(user, 'company.write', authRequired);
  const selectedProjectId = currentProjectId || '';

  const [chapters, setChapters] = useState<ChapterInfo[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersError, setChaptersError] = useState('');
  const [chaptersLoaded, setChaptersLoaded] = useState(false);
  const [chaptersOwnerProjectId, setChaptersOwnerProjectId] = useState('');
  const [showChapterDetails, setShowChapterDetails] = useState(false);

  const [templates, setTemplates] = useState<Array<{ name: string; description: string }>>([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [exportTemplate, setExportTemplate] = useState<string>(DEFAULT_TEMPLATE_NAME);
  const [templateSaveError, setTemplateSaveError] = useState<string>('');
  const [exportingType, setExportingType] = useState<'docx' | 'pdf' | 'zip' | null>(null);
  const [markingCompleted, setMarkingCompleted] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 投标封面信息配置
  const [coverConfig, setCoverConfig] = useState<BidCoverConfig>({ ...DEFAULT_COVER_CONFIG });
  const [coverDirty, setCoverDirty] = useState(false);
  const [coverLoading, setCoverLoading] = useState(false);
  const [coverSaving, setCoverSaving] = useState(false);
  const [coverMsg, setCoverMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 投递门禁（读取项目自查状态）
  const [selfcheckGate, setSelfcheckGate] = useState<{
    loaded: boolean;
    canSubmit: boolean | null;
    blockingReasons: string[];
    manualConfirmRequired: number;
  }>({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
  const [ackRiskBeforeExport, setAckRiskBeforeExport] = useState(false);

  // 企业档案绑定、动态证照水印与导出前核验门禁
  const [companyProfiles, setCompanyProfiles] = useState<CompanyProfileSummary[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [enableWatermark, setEnableWatermark] = useState<boolean>(true);
  const [watermarkText, setWatermarkText] = useState<string>('');
  const [bindingDirty, setBindingDirty] = useState<boolean>(false);
  const [bindingLoaded, setBindingLoaded] = useState<boolean>(false);
  const [bindingSaving, setBindingSaving] = useState<boolean>(false);
  const [bindingMsg, setBindingMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [coverTemplateLoaded, setCoverTemplateLoaded] = useState<boolean>(false);

  const [exportReadiness, setExportReadiness] = useState<ExtendedExportReadinessReport | null>(null);
  const [readinessLoading, setReadinessLoading] = useState<boolean>(false);
  const [readinessError, setReadinessError] = useState<string>('');
  const [allowExpiredCerts, setAllowExpiredCerts] = useState<boolean>(false);
  const [showPendingManualItems, setShowPendingManualItems] = useState<boolean>(true);

  // 一键版式合规预检与异步导出进度
  const [formatChecking, setFormatChecking] = useState(false);
  const [formatCheckProgress, setFormatCheckProgress] = useState<ExportTaskProgressState | null>(null);
  const [formatCheckError, setFormatCheckError] = useState('');
  const [formatCheckResult, setFormatCheckResult] = useState<FormatCheckResultState | null>(null);
  const [exportTaskProgress, setExportTaskProgress] = useState<ExportTaskProgressState | null>(null);
  const [readyExportDownload, setReadyExportDownload] = useState<ReadyExportDownloadState | null>(null);
  const [downloadingReadyFile, setDownloadingReadyFile] = useState(false);
  const [volumeExporting, setVolumeExporting] = useState(false);
  const [volumeExportProgress, setVolumeExportProgress] = useState<ExportTaskProgressState | null>(null);
  const [volumeIncludePdf, setVolumeIncludePdf] = useState(false);
  const [volumeExportResult, setVolumeExportResult] = useState<ExtendedExportVolumesResponse | null>(null);
  const [volumeExportError, setVolumeExportError] = useState('');
  const [volumeDownloadingKey, setVolumeDownloadingKey] = useState<string | null>(null);
  const [volumeGroups, setVolumeGroups] = useState<EditableVolumeGroup[]>([]);
  const [volumeGroupHistory, setVolumeGroupHistory] = useState<EditableVolumeGroup[][]>([]);
  const [volumePlanOrigin, setVolumePlanOrigin] = useState<VolumePlanOrigin>('none');
  const [volumePlanSaving, setVolumePlanSaving] = useState(false);
  const [volumePlanSavedAt, setVolumePlanSavedAt] = useState('');
  const [volumePlanSaveError, setVolumePlanSaveError] = useState('');
  const [volumePlanContext, setVolumePlanContext] = useState<VolumePlanContextResponse | null>(null);
  const [volumePlanContextLoading, setVolumePlanContextLoading] = useState(false);
  const [showTenderVolumeDetails, setShowTenderVolumeDetails] = useState(false);
  const [aiVolumeInstruction, setAiVolumeInstruction] = useState('');
  const [aiVolumeTargetCount, setAiVolumeTargetCount] = useState<string>(AI_VOLUME_COUNT_AUTO);
  const [aiVolumePlanning, setAiVolumePlanning] = useState(false);
  const [aiVolumePlanProgress, setAiVolumePlanProgress] = useState<ExportTaskProgressState | null>(null);
  const [aiVolumePlanError, setAiVolumePlanError] = useState('');
  const [aiVolumePlanSummary, setAiVolumePlanSummary] = useState('');
  const [aiVolumePlanIsRefinement, setAiVolumePlanIsRefinement] = useState(false);
  const [aiVolumePlanAppliedTender, setAiVolumePlanAppliedTender] = useState(false);
  const [aiVolumePlanAppliedUser, setAiVolumePlanAppliedUser] = useState(false);
  const [aiVolumePlanWarnings, setAiVolumePlanWarnings] = useState<string[]>([]);
  const [aiTemplateRecommendation, setAiTemplateRecommendation] =
    useState<VolumePlanTemplateRecommendation | null>(null);
  const [showCoverForm, setShowCoverForm] = useState(false);
  const [showTemplateGrid, setShowTemplateGrid] = useState(false);

  // 项目切换竞态令牌（防止快速切换项目或卸载重挂时旧异步响应覆盖新项目状态）
  const projectSeqRef = useRef(0);
  const readinessSeqRef = useRef(0);
  const volumeContextSeqRef = useRef(0);
  const aiPlanSeqRef = useRef(0);
  const formatPollTokenRef = useRef(0);
  const exportPollTokenRef = useRef(0);
  const volumePlanPollTokenRef = useRef(0);
  const volumeExportPollTokenRef = useRef(0);
  const volumeSaveSeqRef = useRef(0);
  const volumeSaveTimerRef = useRef<number | null>(null);
  const volumePlanHydratedProjectRef = useRef('');
  const chaptersOwnerProjectIdRef = useRef('');
  const chaptersRef = useRef<ChapterInfo[]>([]);
  chaptersRef.current = chapters;
  const volumeInitRef = useRef<{ projectId: string; chapterSignature: string }>({
    projectId: '',
    chapterSignature: '',
  });
  const volumeGroupSeqRef = useRef(0);
  const volumeConfigRef = useRef<{
    origin: VolumePlanOrigin;
    groups: EditableVolumeGroup[];
    history: EditableVolumeGroup[][];
    summary: string;
    isRefinement: boolean;
    appliedTender: boolean;
    appliedUser: boolean;
    warnings: string[];
    templateRec: VolumePlanTemplateRecommendation | null;
  }>({
    origin: 'none',
    groups: [],
    history: [],
    summary: '',
    isRefinement: false,
    appliedTender: false,
    appliedUser: false,
    warnings: [],
    templateRec: null,
  });
  volumeConfigRef.current = {
    origin: volumePlanOrigin,
    groups: volumeGroups,
    history: volumeGroupHistory,
    summary: aiVolumePlanSummary,
    isRefinement: aiVolumePlanIsRefinement,
    appliedTender: aiVolumePlanAppliedTender,
    appliedUser: aiVolumePlanAppliedUser,
    warnings: aiVolumePlanWarnings,
    templateRec: aiTemplateRecommendation,
  };
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      formatPollTokenRef.current += 1;
      exportPollTokenRef.current += 1;
      volumePlanPollTokenRef.current += 1;
      volumeExportPollTokenRef.current += 1;
      if (volumeSaveTimerRef.current !== null) {
        window.clearTimeout(volumeSaveTimerRef.current);
        volumeSaveTimerRef.current = null;
      }
    };
  }, []);

  const exportSnapshotKey = getExportSnapshotKey(selectedProjectId);
  const exportSnapshot = useTaskStore((s) =>
    exportSnapshotKey ? (s.pageSnapshots[exportSnapshotKey] as ExportProjectSnapshot | undefined) : undefined,
  );

  const isSameProjectContext = useCallback((reqProjectId: string, reqSeq: number) => {
    return (
      mountedRef.current &&
      projectSeqRef.current === reqSeq &&
      selectedProjectIdRef.current === reqProjectId
    );
  }, []);

  const patchProjectSnapshot = useCallback((projectId: string, patch: Partial<ExportProjectSnapshot>) => {
    const key = getExportSnapshotKey(projectId);
    if (!key) return;
    useTaskStore.getState().setPageSnapshot(key, patch);
  }, []);

  const loadTemplates = useCallback(async () => {
    setTemplatesLoading(true);
    try {
      const res = await formatApi.listTemplates();
      if (mountedRef.current) {
        setTemplates(res.data.templates || []);
      }
    } catch (e) {
      console.error('加载模板列表失败', e);
    } finally {
      if (mountedRef.current) {
        setTemplatesLoading(false);
      }
    }
  }, []);

  const loadCoverAndTemplate = useCallback(async (projectId: string, seq: number) => {
    if (!projectId) {
      setCoverConfig({ ...DEFAULT_COVER_CONFIG });
      setCoverDirty(false);
      setCoverMsg(null);
      setCoverTemplateLoaded(false);
      return;
    }
    setCoverLoading(true);
    setCoverTemplateLoaded(false);
    try {
      const res = await formatApi.getProjectCover(projectId);
      if (projectSeqRef.current !== seq) return;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      } else {
        setCoverConfig({ ...DEFAULT_COVER_CONFIG });
      }
      setCoverDirty(false);
      if (res.data?.export_template) {
        setExportTemplate(res.data.export_template);
      }
    } catch (e) {
      if (projectSeqRef.current !== seq) return;
      console.error('加载封面配置失败', e);
    } finally {
      if (projectSeqRef.current === seq) {
        setCoverLoading(false);
        setCoverTemplateLoaded(true);
      }
    }
  }, []);

  const loadCompanyBinding = useCallback(async (projectId: string, seq: number) => {
    const projName = useAppStore.getState().projects.find((p) => p.id === projectId)?.name || '';
    const defaultWmText = getDefaultWatermarkText(projName);
    setProfilesLoading(true);
    if (!projectId) {
      try {
        const profRes = await projectCompanyApi.listProfiles();
        if (projectSeqRef.current !== seq) return;
        setCompanyProfiles(Array.isArray(profRes.data?.profiles) ? profRes.data.profiles : []);
      } catch {
        // 忽略无企业档案服务或权限异常
      } finally {
        if (projectSeqRef.current === seq) {
          setProfilesLoading(false);
          setBindingLoaded(false);
        }
      }
      return;
    }

    setBindingLoaded(false);
    try {
      const [profilesSettled, bindingSettled] = await Promise.allSettled([
        projectCompanyApi.listProfiles(),
        projectCompanyApi.getProjectBinding(projectId),
      ]);
      if (projectSeqRef.current !== seq) return;

      const profiles: CompanyProfileSummary[] =
        profilesSettled.status === 'fulfilled' && Array.isArray(profilesSettled.value.data?.profiles)
          ? profilesSettled.value.data.profiles
          : [];
      const defaultProfileId =
        profilesSettled.status === 'fulfilled'
          ? profilesSettled.value.data?.default_profile_id ||
            profiles.find((p) => p.is_default)?.id ||
            ''
          : '';
      setCompanyProfiles(profiles);

      const binding =
        bindingSettled.status === 'fulfilled' ? bindingSettled.value.data : undefined;

      let resolvedProfileId = '';
      if (typeof binding?.company_profile_id === 'string' && binding.company_profile_id.trim()) {
        resolvedProfileId = binding.company_profile_id.trim();
      } else if (
        typeof binding?.effective_profile_id === 'string' &&
        binding.effective_profile_id.trim()
      ) {
        resolvedProfileId = binding.effective_profile_id.trim();
      } else if (binding?.company_profile_id === '') {
        resolvedProfileId = '';
      } else if (defaultProfileId) {
        resolvedProfileId = defaultProfileId;
      }

      if (resolvedProfileId && profiles.length > 0 && !profiles.some((p) => p.id === resolvedProfileId)) {
        resolvedProfileId = defaultProfileId && profiles.some((p) => p.id === defaultProfileId) ? defaultProfileId : '';
      }

      const wm = binding?.export_watermark;
      const resolvedWmEnabled = typeof wm?.enabled === 'boolean' ? wm.enabled : true;
      const resolvedWmText = typeof wm?.text === 'string' && wm.text.trim() ? wm.text : defaultWmText;

      setSelectedProfileId(resolvedProfileId);
      setEnableWatermark(resolvedWmEnabled);
      setWatermarkText(resolvedWmText);
      setBindingDirty(false);
    } catch {
      if (projectSeqRef.current !== seq) return;
      setEnableWatermark(true);
      setWatermarkText(defaultWmText);
      setBindingDirty(false);
    } finally {
      if (projectSeqRef.current === seq) {
        setProfilesLoading(false);
        setBindingLoaded(true);
      }
    }
  }, []);

  const handleJumpToPendingManualItem = useCallback(
    (item: PendingManualItem) => {
      if (selectedProjectId) {
        setCurrentProject(selectedProjectId);
      }
      const params = new URLSearchParams();
      params.set('tab', 'generate');
      if (item.chapter_id) {
        params.set('chapterId', item.chapter_id);
      }
      if (item.raw_marker) {
        params.set('highlight', item.raw_marker);
      }
      const targetLoc = [item.chapter_title, item.sub_section, item.location]
        .filter(Boolean)
        .join(' · ');
      toast.info(
        `已跳转至正文生成页，请打开「${targetLoc}」补充「${item.label}」`,
        { id: 'export-pending-manual-jump', duration: 7000 },
      );
      navigate(`/generate?${params.toString()}`);
    },
    [navigate, selectedProjectId, setCurrentProject],
  );

  const handleJumpToDarkBidLeak = useCallback(
    (leak: ExtendedDarkBidLeak) => {
      if (selectedProjectId) {
        setCurrentProject(selectedProjectId);
      }
      const route = buildDarkBidLeakJumpRoute(leak);
      toast.info(
        `已定位至「${leak.chapter_title}」，并预填暗标脱敏修改建议`,
        { id: 'export-dark-bid-leak-jump', duration: 6000 },
      );
      navigate(route);
    },
    [navigate, selectedProjectId, setCurrentProject],
  );

  const handleJumpToUnreadyChapter = useCallback(
    (item: UnreadyChapterItem) => {
      if (selectedProjectId) {
        setCurrentProject(selectedProjectId);
      }
      const route = buildUnreadyChapterJumpRoute(item);
      toast.info(
        `已跳转至「${item.title}」，请补全该章正文`,
        { id: 'export-unready-chapter-jump', duration: 5000 },
      );
      navigate(route);
    },
    [navigate, selectedProjectId, setCurrentProject],
  );

  const loadExportReadiness = useCallback(
    async (projectId: string, templateName: string, profileId: string) => {
      if (!projectId) {
        setExportReadiness(null);
        setReadinessError('');
        setReadinessLoading(false);
        return;
      }
      const reqSeq = projectSeqRef.current;
      const checkSeq = ++readinessSeqRef.current;
      setReadinessLoading(true);
      setReadinessError('');
      const payload = {
        template: templateName,
        ...(profileId ? { company_profile_id: profileId } : {}),
      };
      try {
        let data: ExtendedExportReadinessReport | null = null;
        try {
          const res = await api.post<ExtendedExportReadinessReport>(
            `/generate/${encodeURIComponent(projectId)}/export/readiness`,
            payload,
          );
          data = res.data || null;
        } catch (unifiedErr) {
          const st = (unifiedErr as { response?: { status?: number } })?.response?.status;
          if (st === 404 || st === 405) {
            const legacyRes = await projectCompanyApi.checkProjectExportReadiness(projectId, payload);
            data = (legacyRes.data || null) as ExtendedExportReadinessReport | null;
          } else {
            throw unifiedErr;
          }
        }
        if (!isSameProjectContext(projectId, reqSeq) || readinessSeqRef.current !== checkSeq) return;
        setExportReadiness(data);
      } catch (e) {
        if (!isSameProjectContext(projectId, reqSeq) || readinessSeqRef.current !== checkSeq) return;
        setExportReadiness(null);
        setReadinessError(getApiErrorMessage(e, '导出前完整性与合规核验失败'));
      } finally {
        if (isSameProjectContext(projectId, reqSeq) && readinessSeqRef.current === checkSeq) {
          setReadinessLoading(false);
        }
      }
    },
    [isSameProjectContext],
  );

  const loadVolumePlanContext = useCallback(
    async (projectId: string, templateName: string) => {
      if (!projectId) {
        setVolumePlanContext(null);
        setVolumePlanContextLoading(false);
        return;
      }
      const reqSeq = projectSeqRef.current;
      const ctxSeq = ++volumeContextSeqRef.current;
      setVolumePlanContextLoading(true);
      try {
        const res = await formatApi.getVolumePlanContext(projectId, templateName);
        if (!isSameProjectContext(projectId, reqSeq) || volumeContextSeqRef.current !== ctxSeq) return;
        setVolumePlanContext(res.data || null);
      } catch {
        if (!isSameProjectContext(projectId, reqSeq) || volumeContextSeqRef.current !== ctxSeq) return;
        setVolumePlanContext(null);
      } finally {
        if (isSameProjectContext(projectId, reqSeq) && volumeContextSeqRef.current === ctxSeq) {
          setVolumePlanContextLoading(false);
        }
      }
    },
    [isSameProjectContext],
  );

  // 只读拉取历史检查报告中最新的 selfcheck 报告（严禁在页面加载时 POST /selfcheck 刷报告表）
  const loadSelfcheckGate = useCallback(async (projectId: string, seq: number) => {
    if (!projectId) {
      setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
      setAckRiskBeforeExport(false);
      return;
    }
    try {
      const res = await checkApi.listReports(projectId);
      if (projectSeqRef.current !== seq) return;
      const reportList = Array.isArray(res.data?.reports) ? res.data.reports : [];
      const latestSelfcheck = reportList.find(
        (r) => String(r.type || '').toLowerCase() === 'selfcheck',
      );
      if (!latestSelfcheck || !latestSelfcheck.summary || typeof latestSelfcheck.summary !== 'object') {
        setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
        setAckRiskBeforeExport(false);
        return;
      }
      const payload = latestSelfcheck.summary;
      const hasFailedNum = typeof payload.failed === 'number' && Number.isFinite(payload.failed);
      const hasPendingNum = typeof payload.pending === 'number' && Number.isFinite(payload.pending);
      const failedCount = hasFailedNum ? Number(payload.failed) : 0;
      const pendingCountNum = hasPendingNum ? Number(payload.pending) : 0;

      let canSubmit: boolean | null = null;
      if (typeof payload.can_submit === 'boolean') {
        canSubmit = payload.can_submit;
      } else if (hasFailedNum || hasPendingNum) {
        canSubmit = failedCount === 0 && pendingCountNum === 0;
      }

      const blockingReasons = Array.isArray(payload.blocking_reasons)
        ? payload.blocking_reasons.map((x) => String(x)).filter(Boolean)
        : [];
      if (canSubmit === false && blockingReasons.length === 0) {
        const issueParts: string[] = [];
        if (failedCount > 0) issueParts.push(`${failedCount} 项未通过`);
        if (pendingCountNum > 0) issueParts.push(`${pendingCountNum} 项待核查`);
        if (issueParts.length > 0) {
          blockingReasons.push(`存在 ${issueParts.join('、')}，请前往「标书合规审查」逐项处理`);
        } else {
          blockingReasons.push('废标自查未全部通过，请前往「标书合规审查」核查处理');
        }
      }

      let manualConfirmRequired = 0;
      if (Array.isArray(payload.manual_confirm_required)) {
        manualConfirmRequired = payload.manual_confirm_required.length;
      } else if (
        typeof payload.manual_confirm_required === 'number' &&
        Number.isFinite(payload.manual_confirm_required)
      ) {
        manualConfirmRequired = Math.max(0, Math.floor(payload.manual_confirm_required));
      } else if (typeof payload.manual === 'number' && Number.isFinite(payload.manual)) {
        manualConfirmRequired = Math.max(0, Math.floor(payload.manual));
      }

      setSelfcheckGate({
        loaded: canSubmit !== null,
        canSubmit,
        blockingReasons,
        manualConfirmRequired,
      });
      setAckRiskBeforeExport(false);
    } catch {
      if (projectSeqRef.current !== seq) return;
      setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
    }
  }, []);

  const loadChapters = useCallback(async (projectId: string, seq?: number) => {
    const activeSeq = seq ?? projectSeqRef.current;
    if (!projectId) {
      chaptersOwnerProjectIdRef.current = '';
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersOwnerProjectId('');
      setChaptersError('');
      return;
    }
    setChaptersLoading(true);
    setChaptersError('');
    try {
      const res = await generateApi.listChapters(projectId);
      if (projectSeqRef.current !== activeSeq || selectedProjectIdRef.current !== projectId) return;
      const list = Array.isArray(res.data?.chapters) ? res.data.chapters : [];
      const sorted = [...list].sort((a, b) => a.sort_order - b.sort_order);
      chaptersOwnerProjectIdRef.current = projectId;
      setChapters(sorted);
      setChaptersOwnerProjectId(projectId);
      setChaptersLoaded(true);
      if (sorted.filter(isChapterGenerated).length === 0) {
        void refreshProjects().catch(() => undefined);
      }
    } catch (e) {
      if (projectSeqRef.current !== activeSeq || selectedProjectIdRef.current !== projectId) return;
      chaptersOwnerProjectIdRef.current = '';
      setChapters([]);
      setChaptersLoaded(false);
      setChaptersOwnerProjectId('');
      setChaptersError(getApiErrorMessage(e, '加载项目章节失败'));
    } finally {
      if (projectSeqRef.current === activeSeq) {
        setChaptersLoading(false);
      }
    }
  }, [refreshProjects]);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  const downloadExportTaskFile = useCallback(
    async (
      reqProjectId: string,
      taskId: string,
      filename: string,
      exportType: 'docx' | 'pdf' | 'package',
    ) => {
      setDownloadingReadyFile(true);
      try {
        const res = await generateApi.downloadExportTask(reqProjectId, taskId);
        const mimeType =
          exportType === 'pdf'
            ? 'application/pdf'
            : exportType === 'package'
              ? 'application/zip'
              : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || `投标文件.${exportType === 'pdf' ? 'pdf' : exportType === 'package' ? 'zip' : 'docx'}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 3000);
        const downloadedKb = Math.max(1, Math.round(blob.size / 1024));
        const snapReady = useTaskStore
          .getState()
          .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(reqProjectId))?.readyExportDownload;
        if (snapReady && snapReady.taskId === taskId) {
          patchProjectSnapshot(reqProjectId, { readyExportDownload: { ...snapReady, downloadedKb } });
        }
        if (mountedRef.current && selectedProjectIdRef.current === reqProjectId) {
          setReadyExportDownload((prev) =>
            prev && prev.taskId === taskId ? { ...prev, downloadedKb } : prev,
          );
        }
      } catch (e) {
        const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '下载导出文件失败，文件可能已过期，请重新导出') };
        patchProjectSnapshot(reqProjectId, { exportMsg: errMsg });
        if (mountedRef.current && selectedProjectIdRef.current === reqProjectId) {
          setExportMsg(errMsg);
        }
      } finally {
        if (mountedRef.current) {
          setDownloadingReadyFile(false);
        }
      }
    },
    [patchProjectSnapshot],
  );

  const pollProjectFormatCheckTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      fallbackTemplate: string,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++formatPollTokenRef.current;
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          formatChecking: true,
          formatCheckProgress: initial,
          formatCheckError: '',
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setFormatChecking(true);
          setFormatCheckProgress(initial);
          setFormatCheckError('');
        }
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && formatPollTokenRef.current === token && projectSeqRef.current === reqSeq) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || formatPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || formatPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.15,
              message: task.progress_message || '正在执行版式合规预检...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
            };
            patchProjectSnapshot(reqProjectId, { formatChecking: true, formatCheckProgress: nextProg });
            setFormatChecking(true);
            setFormatCheckProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errText = String(body.error || '版式合规预检失败');
              patchProjectSnapshot(reqProjectId, {
                formatChecking: false,
                formatCheckProgress: null,
                formatCheckError: errText,
                formatCheckResult: null,
              });
              setFormatChecking(false);
              setFormatCheckProgress(null);
              setFormatCheckError(errText);
              return;
            }
            const nextResult = parseFormatCheckResultPayload(body, fallbackTemplate);
            patchProjectSnapshot(reqProjectId, {
              formatChecking: false,
              formatCheckProgress: null,
              formatCheckError: '',
              formatCheckResult: nextResult,
            });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            setFormatCheckError('');
            setFormatCheckResult(nextResult);
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, { formatChecking: false, formatCheckProgress: null });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            return;
          }
          const errText = task.error || '版式合规预检失败';
          patchProjectSnapshot(reqProjectId, {
            formatChecking: false,
            formatCheckProgress: null,
            formatCheckError: errText,
          });
          setFormatChecking(false);
          setFormatCheckProgress(null);
          setFormatCheckError(errText);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, { formatChecking: false, formatCheckProgress: null });
            setFormatChecking(false);
            setFormatCheckProgress(null);
            return;
          }
        }
      }
    },
    [isSameProjectContext, patchProjectSnapshot],
  );

  const pollProjectExportTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      kind: 'docx' | 'pdf' | 'zip',
      autoDownloadOnFinish: boolean,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++exportPollTokenRef.current;
      const exportType = mapKindToExportType(kind);
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          exportingType: kind,
          exportTaskProgress: initial,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setExportingType(kind);
          setExportTaskProgress(initial);
        }
      }
      let firstLoop = Boolean(initial);
      while (mountedRef.current && exportPollTokenRef.current === token && projectSeqRef.current === reqSeq) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (!mountedRef.current || exportPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
        try {
          const res = await tasksApi.get(taskId);
          if (!mountedRef.current || exportPollTokenRef.current !== token || projectSeqRef.current !== reqSeq) return;
          const task = res.data;
          const resolvedKind = mapExportTypeToKind(task.meta?.export_type || exportType);
          const resolvedExportType = mapKindToExportType(resolvedKind);
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.15,
              message: task.progress_message || '正在组装并生成标书交付文件...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
              exportType: resolvedExportType,
            };
            patchProjectSnapshot(reqProjectId, { exportingType: resolvedKind, exportTaskProgress: nextProg });
            setExportingType(resolvedKind);
            setExportTaskProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object' ? task.result : {}) as Record<string, unknown>;
            if (body.success === false) {
              const errMsg = { type: 'error' as const, text: String(body.error || '导出失败') };
              patchProjectSnapshot(reqProjectId, {
                exportingType: null,
                exportTaskProgress: null,
                exportMsg: errMsg,
              });
              setExportingType(null);
              setExportTaskProgress(null);
              setExportMsg(errMsg);
              return;
            }
            const proj = useAppStore.getState().projects.find((p) => p.id === reqProjectId);
            const fallbackExt = resolvedExportType === 'pdf' ? 'pdf' : resolvedExportType === 'package' ? 'zip' : 'docx';
            const filename = String(body.filename || `${proj?.name || '投标文件'}.${fallbackExt}`);
            const readyInfo: ReadyExportDownloadState = {
              taskId,
              projectId: reqProjectId,
              exportType: resolvedExportType,
              filename,
              isDraft: Boolean(body.is_draft),
              exportId: body.export_id ? String(body.export_id) : undefined,
              fromBackground: !autoDownloadOnFinish,
            };
            patchProjectSnapshot(reqProjectId, {
              exportingType: null,
              exportTaskProgress: null,
              readyExportDownload: readyInfo,
              exportMsg: null,
            });
            setExportingType(null);
            setExportTaskProgress(null);
            setReadyExportDownload(readyInfo);
            setExportMsg(null);
            void useAppStore.getState().refreshProjects().catch(() => undefined);
            if (autoDownloadOnFinish && isSameProjectContext(reqProjectId, reqSeq)) {
              void downloadExportTaskFile(reqProjectId, taskId, filename, resolvedExportType);
            }
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, { exportingType: null, exportTaskProgress: null });
            setExportingType(null);
            setExportTaskProgress(null);
            return;
          }
          const errMsg = { type: 'error' as const, text: task.error || '导出任务执行失败' };
          patchProjectSnapshot(reqProjectId, {
            exportingType: null,
            exportTaskProgress: null,
            exportMsg: errMsg,
          });
          setExportingType(null);
          setExportTaskProgress(null);
          setExportMsg(errMsg);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, { exportingType: null, exportTaskProgress: null });
            setExportingType(null);
            setExportTaskProgress(null);
            return;
          }
        }
      }
    },
    [downloadExportTaskFile, isSameProjectContext, patchProjectSnapshot],
  );

  const persistVolumePlanToServer = useCallback(
    (
      projectId: string,
      nextGroups: EditableVolumeGroup[],
      nextOrigin: VolumePlanOrigin,
      options?: { debounceMs?: number; allowClear?: boolean },
    ) => {
      if (!projectId) return;
      const validIds = new Set(chaptersRef.current.map((c) => c.id));
      const nonEmptyPayload = nextGroups
        .map((g) => ({
          title: g.title.trim(),
          chapter_ids: g.chapterIds.filter((id) => validIds.has(id)),
          ...(g.reason?.trim() ? { reason: g.reason.trim() } : {}),
        }))
        .filter((g) => g.chapter_ids.length > 0)
        .map((g, idx) => ({
          title: g.title || `第${idx + 1}分册`,
          chapter_ids: g.chapter_ids,
          ...(g.reason ? { reason: g.reason } : {}),
        }));

      // 刚新建空分册壳尚未分配任何章节时，不误清空数据库中已存方案
      if (nonEmptyPayload.length === 0 && nextGroups.length > 0 && !options?.allowClear) {
        return;
      }

      if (volumeSaveTimerRef.current !== null) {
        window.clearTimeout(volumeSaveTimerRef.current);
        volumeSaveTimerRef.current = null;
      }
      const saveSeq = ++volumeSaveSeqRef.current;
      const reqSeq = projectSeqRef.current;

      const doSave = async () => {
        if (!mountedRef.current || volumeSaveSeqRef.current !== saveSeq) return;
        if (isSameProjectContext(projectId, reqSeq)) {
          setVolumePlanSaving(true);
          setVolumePlanSaveError('');
        }
        try {
          const cur = volumeConfigRef.current;
          const payload: SaveVolumePlanPayload = {
            volume_groups: nonEmptyPayload,
            origin: nextOrigin === 'ai' ? 'ai' : 'custom',
            basis_summary: nonEmptyPayload.length > 0 ? cur.summary : '',
            is_refinement: nonEmptyPayload.length > 0 ? cur.isRefinement : false,
            applied_tender_requirements: nonEmptyPayload.length > 0 ? cur.appliedTender : false,
            applied_user_instruction: nonEmptyPayload.length > 0 ? cur.appliedUser : false,
            warnings: nonEmptyPayload.length > 0 ? cur.warnings : [],
            template_recommendation: nonEmptyPayload.length > 0 ? cur.templateRec : null,
          };
          const res = await formatApi.saveVolumePlan(projectId, payload);
          if (!isSameProjectContext(projectId, reqSeq) || volumeSaveSeqRef.current !== saveSeq) {
            return;
          }
          const updatedAt = String(res.data?.saved_volume_plan?.updated_at || '');
          setVolumePlanSavedAt(updatedAt);
          setVolumePlanSaveError('');
          patchProjectSnapshot(projectId, { volumePlanSavedAt: updatedAt });
        } catch (e) {
          if (!isSameProjectContext(projectId, reqSeq) || volumeSaveSeqRef.current !== saveSeq) {
            return;
          }
          setVolumePlanSaveError(getApiErrorMessage(e, '分册方案自动保存失败，请稍后重试'));
        } finally {
          if (isSameProjectContext(projectId, reqSeq) && volumeSaveSeqRef.current === saveSeq) {
            setVolumePlanSaving(false);
          }
        }
      };

      const delay = options?.debounceMs ?? 0;
      if (delay > 0) {
        volumeSaveTimerRef.current = window.setTimeout(() => {
          volumeSaveTimerRef.current = null;
          void doSave();
        }, delay);
      } else {
        void doSave();
      }
    },
    [isSameProjectContext, patchProjectSnapshot],
  );

  const applyAiVolumePlanResult = useCallback(
    (
      reqProjectId: string,
      reqSeq: number,
      data: Partial<PlanVolumesResponse>,
      options?: { silentToast?: boolean },
    ): boolean => {
      const currentChapters = chaptersRef.current;
      const validChapterIdSet = new Set(currentChapters.map((c) => c.id));
      const seenIds = new Set<string>();
      const rawGroups = Array.isArray(data.volume_groups) ? data.volume_groups : [];
      const mappedGroups: EditableVolumeGroup[] = rawGroups
        .map((g, idx) => {
          const rawIds = Array.isArray(g.chapter_ids) ? g.chapter_ids : [];
          const chapterIds = rawIds.filter((id) => {
            if (validChapterIdSet.size > 0 && !validChapterIdSet.has(id)) return false;
            if (seenIds.has(id)) return false;
            seenIds.add(id);
            return true;
          });
          volumeGroupSeqRef.current += 1;
          return {
            id: `vol-ai-${Date.now()}-${volumeGroupSeqRef.current}-${idx + 1}`,
            title: (g.title || '').trim() || `第${idx + 1}分册`,
            chapterIds,
            ...(typeof g.reason === 'string' && g.reason.trim() ? { reason: g.reason.trim() } : {}),
          };
        })
        .filter((g) => g.chapterIds.length > 0);

      if (mappedGroups.length === 0) {
        const errMsg = 'AI 未返回与当前目录匹配的有效分册分组，请调整要求后重试。';
        patchProjectSnapshot(reqProjectId, {
          aiVolumePlanning: false,
          aiVolumePlanProgress: null,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setAiVolumePlanning(false);
          setAiVolumePlanProgress(null);
          setAiVolumePlanError(errMsg);
        }
        return false;
      }

      const prevCfg = volumeConfigRef.current;
      const nextHistory =
        prevCfg.groups.length > 0
          ? [...prevCfg.history.slice(-9), prevCfg.groups]
          : prevCfg.history;
      const nextIsRefinement = Boolean(data.is_refinement);
      const nextSummary =
        (data.basis_summary || '').trim() ||
        (nextIsRefinement ? 'AI 已按您的要求微调当前分册方案' : 'AI 已完成分册编排');
      const nextWarnings = Array.isArray(data.warnings) ? data.warnings : [];
      const nextAppliedTender = Boolean(data.applied_tender_requirements);
      const nextAppliedUser = Boolean(data.applied_user_instruction);
      const nextTemplateRec = data.template_recommendation ?? null;
      const nextSavedAt = String(data.updated_at || '');

      patchProjectSnapshot(reqProjectId, {
        volumeGroups: mappedGroups,
        volumeGroupHistory: nextHistory,
        volumePlanOrigin: 'ai',
        volumePlanSavedAt: nextSavedAt,
        aiVolumePlanning: false,
        aiVolumePlanProgress: null,
        aiVolumeInstruction: '',
        aiVolumeTargetCount: AI_VOLUME_COUNT_AUTO,
        aiVolumePlanSummary: nextSummary,
        aiVolumePlanIsRefinement: nextIsRefinement,
        aiVolumePlanAppliedTender: nextAppliedTender,
        aiVolumePlanAppliedUser: nextAppliedUser,
        aiVolumePlanWarnings: nextWarnings,
        ...(nextTemplateRec ? { aiTemplateRecommendation: nextTemplateRec } : {}),
        volumeExportError: '',
      });

      if (isSameProjectContext(reqProjectId, reqSeq)) {
        volumePlanHydratedProjectRef.current = reqProjectId;
        setVolumeGroupHistory(nextHistory);
        setVolumeGroups(mappedGroups);
        setVolumePlanOrigin('ai');
        setVolumePlanSavedAt(nextSavedAt);
        setVolumePlanSaveError('');
        setAiVolumePlanning(false);
        setAiVolumePlanProgress(null);
        setAiVolumePlanError('');
        setAiVolumePlanSummary(nextSummary);
        setAiVolumePlanIsRefinement(nextIsRefinement);
        setAiVolumePlanAppliedTender(nextAppliedTender);
        setAiVolumePlanAppliedUser(nextAppliedUser);
        setAiVolumePlanWarnings(nextWarnings);
        if (nextTemplateRec) {
          setAiTemplateRecommendation(nextTemplateRec);
        }
        setAiVolumeInstruction('');
        setAiVolumeTargetCount(AI_VOLUME_COUNT_AUTO);
        if (!options?.silentToast) {
          toast.success(
            nextIsRefinement
              ? `AI 已微调并自动保存分册方案（当前 ${mappedGroups.length} 册）`
              : `AI 已生成并自动保存 ${mappedGroups.length} 个分册方案`,
          );
        }
      }
      return true;
    },
    [isSameProjectContext, patchProjectSnapshot],
  );

  const pollVolumePlanTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++volumePlanPollTokenRef.current;
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          aiVolumePlanning: true,
          aiVolumePlanProgress: initial,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setAiVolumePlanning(true);
          setAiVolumePlanProgress(initial);
          setAiVolumePlanError('');
        }
      }
      let firstLoop = Boolean(initial);
      while (
        mountedRef.current &&
        volumePlanPollTokenRef.current === token &&
        projectSeqRef.current === reqSeq
      ) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (
          !mountedRef.current ||
          volumePlanPollTokenRef.current !== token ||
          projectSeqRef.current !== reqSeq
        ) {
          return;
        }
        try {
          const res = await tasksApi.get(taskId);
          if (
            !mountedRef.current ||
            volumePlanPollTokenRef.current !== token ||
            projectSeqRef.current !== reqSeq
          ) {
            return;
          }
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.15,
              message: task.progress_message || '正在调用 AI 智能编排分册方案...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
            };
            patchProjectSnapshot(reqProjectId, {
              aiVolumePlanning: true,
              aiVolumePlanProgress: nextProg,
            });
            setAiVolumePlanning(true);
            setAiVolumePlanProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const body = (task.result && typeof task.result === 'object'
              ? task.result
              : {}) as Partial<PlanVolumesResponse>;
            applyAiVolumePlanResult(reqProjectId, reqSeq, body);
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, {
              aiVolumePlanning: false,
              aiVolumePlanProgress: null,
            });
            setAiVolumePlanning(false);
            setAiVolumePlanProgress(null);
            return;
          }
          const errText = task.error || 'AI 智能分册失败，请检查模型配置或稍后重试';
          patchProjectSnapshot(reqProjectId, {
            aiVolumePlanning: false,
            aiVolumePlanProgress: null,
          });
          setAiVolumePlanning(false);
          setAiVolumePlanProgress(null);
          setAiVolumePlanError(errText);
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, {
              aiVolumePlanning: false,
              aiVolumePlanProgress: null,
            });
            setAiVolumePlanning(false);
            setAiVolumePlanProgress(null);
            return;
          }
        }
      }
    },
    [applyAiVolumePlanResult, isSameProjectContext, patchProjectSnapshot],
  );

  const pollVolumeExportTask = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      taskId: string,
      reqTemplate: string,
      initial?: ExportTaskProgressState,
    ) => {
      const token = ++volumeExportPollTokenRef.current;
      if (initial) {
        patchProjectSnapshot(reqProjectId, {
          volumeExporting: true,
          volumeExportProgress: initial,
          volumeExportError: '',
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setVolumeExporting(true);
          setVolumeExportProgress(initial);
          setVolumeExportError('');
        }
      }
      let firstLoop = Boolean(initial);
      while (
        mountedRef.current &&
        volumeExportPollTokenRef.current === token &&
        projectSeqRef.current === reqSeq
      ) {
        if (!firstLoop) {
          await new Promise((r) => window.setTimeout(r, 800));
        }
        firstLoop = false;
        if (
          !mountedRef.current ||
          volumeExportPollTokenRef.current !== token ||
          projectSeqRef.current !== reqSeq
        ) {
          return;
        }
        try {
          const res = await tasksApi.get(taskId);
          if (
            !mountedRef.current ||
            volumeExportPollTokenRef.current !== token ||
            projectSeqRef.current !== reqSeq
          ) {
            return;
          }
          const task = res.data;
          if (task.status === 'pending' || task.status === 'running') {
            const nextProg: ExportTaskProgressState = {
              taskId,
              progress: typeof task.progress === 'number' ? task.progress : 0.12,
              message: task.progress_message || '正在逐册生成独立分册文档...',
              elapsedSeconds: typeof task.elapsed_seconds === 'number' ? task.elapsed_seconds : 0,
            };
            patchProjectSnapshot(reqProjectId, {
              volumeExporting: true,
              volumeExportProgress: nextProg,
            });
            setVolumeExporting(true);
            setVolumeExportProgress(nextProg);
            continue;
          }
          useTaskStore.getState().markTaskConsumed(taskId);
          if (task.status === 'completed') {
            const data = (task.result && typeof task.result === 'object'
              ? task.result
              : null) as ExtendedExportVolumesResponse | null;
            patchProjectSnapshot(reqProjectId, {
              volumeExporting: false,
              volumeExportProgress: null,
              volumeExportResult: data,
              volumeExportError: '',
            });
            setVolumeExporting(false);
            setVolumeExportProgress(null);
            setVolumeExportResult(data);
            setVolumeExportError('');
            void useAppStore.getState().refreshProjects().catch(() => undefined);
            return;
          }
          if (task.status === 'cancelled') {
            patchProjectSnapshot(reqProjectId, {
              volumeExporting: false,
              volumeExportProgress: null,
            });
            setVolumeExporting(false);
            setVolumeExportProgress(null);
            return;
          }
          const errText = task.error || '分册独立导出失败，请稍后重试';
          patchProjectSnapshot(reqProjectId, {
            volumeExporting: false,
            volumeExportProgress: null,
            volumeExportError: errText,
          });
          setVolumeExporting(false);
          setVolumeExportProgress(null);
          setVolumeExportError(errText);
          if (errText.includes('拦截') || errText.includes('过期')) {
            void loadExportReadiness(reqProjectId, reqTemplate, selectedProfileId);
          }
          return;
        } catch (e) {
          const status = (e as { response?: { status?: number } })?.response?.status;
          if (status === 404) {
            patchProjectSnapshot(reqProjectId, {
              volumeExporting: false,
              volumeExportProgress: null,
            });
            setVolumeExporting(false);
            setVolumeExportProgress(null);
            return;
          }
        }
      }
    },
    [isSameProjectContext, loadExportReadiness, patchProjectSnapshot, selectedProfileId],
  );

  const handleCancelExportPageTask = useCallback(
    async (taskId: string, kind: 'format_check' | 'export' | 'volume_plan' | 'volume_export') => {
      if (kind === 'format_check') {
        formatPollTokenRef.current += 1;
      } else if (kind === 'export') {
        exportPollTokenRef.current += 1;
      } else if (kind === 'volume_plan') {
        volumePlanPollTokenRef.current += 1;
      } else {
        volumeExportPollTokenRef.current += 1;
      }
      try {
        await tasksApi.cancel(taskId);
      } catch {
        // 忽略已终态任务
      }
      useTaskStore.getState().markTaskConsumed(taskId);
      const pid = selectedProjectIdRef.current;
      if (kind === 'format_check') {
        setFormatChecking(false);
        setFormatCheckProgress(null);
        if (pid) patchProjectSnapshot(pid, { formatChecking: false, formatCheckProgress: null });
      } else if (kind === 'export') {
        setExportingType(null);
        setExportTaskProgress(null);
        if (pid) patchProjectSnapshot(pid, { exportingType: null, exportTaskProgress: null });
      } else if (kind === 'volume_plan') {
        setAiVolumePlanning(false);
        setAiVolumePlanProgress(null);
        if (pid) patchProjectSnapshot(pid, { aiVolumePlanning: false, aiVolumePlanProgress: null });
      } else {
        setVolumeExporting(false);
        setVolumeExportProgress(null);
        if (pid) patchProjectSnapshot(pid, { volumeExporting: false, volumeExportProgress: null });
      }
    },
    [patchProjectSnapshot],
  );

  const restoreProjectExportTasks = useCallback(
    async (projectId: string, seq: number) => {
      if (!projectId) return;
      try {
        const res = await tasksApi.list({
          project_id: projectId,
          task_types: ['project_format_check', 'project_export', 'volume_plan', 'volume_export'],
        });
        if (!isSameProjectContext(projectId, seq)) return;
        const activeTasks = Array.isArray(res.data?.active_tasks) ? res.data.active_tasks : [];
        const latestByType = res.data?.latest_by_type || {};

        // 1. 恢复或消费版式合规预检任务
        const activeCheck = activeTasks.find((t) => t.task_type === 'project_format_check');
        if (activeCheck?.task_id) {
          const tpl = String(activeCheck.meta?.template || DEFAULT_TEMPLATE_NAME);
          const initProg: ExportTaskProgressState = {
            taskId: activeCheck.task_id,
            progress: typeof activeCheck.progress === 'number' ? activeCheck.progress : 0.15,
            message: activeCheck.progress_message || '正在后台执行版式合规预检...',
            elapsedSeconds: typeof activeCheck.elapsed_seconds === 'number' ? activeCheck.elapsed_seconds : 0,
          };
          void pollProjectFormatCheckTask(projectId, seq, activeCheck.task_id, tpl, initProg);
        } else {
          const latestCheck = latestByType.project_format_check;
          if (latestCheck?.task_id && !useTaskStore.getState().isTaskConsumed(latestCheck.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestCheck.task_id);
            const tpl = String(latestCheck.meta?.template || DEFAULT_TEMPLATE_NAME);
            if (latestCheck.status === 'completed') {
              try {
                const full = await tasksApi.get(latestCheck.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const body = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : {}) as Record<string, unknown>;
                if (body.success === false) {
                  const errText = String(body.error || '版式合规预检失败');
                  patchProjectSnapshot(projectId, {
                    formatChecking: false,
                    formatCheckProgress: null,
                    formatCheckError: errText,
                  });
                  setFormatChecking(false);
                  setFormatCheckProgress(null);
                  setFormatCheckError(errText);
                } else {
                  const parsed = parseFormatCheckResultPayload(body, tpl);
                  patchProjectSnapshot(projectId, {
                    formatChecking: false,
                    formatCheckProgress: null,
                    formatCheckError: '',
                    formatCheckResult: parsed,
                  });
                  setFormatChecking(false);
                  setFormatCheckProgress(null);
                  setFormatCheckError('');
                  setFormatCheckResult(parsed);
                }
              } catch {
                // 忽略
              }
            } else if (latestCheck.status === 'failed' && latestCheck.error) {
              patchProjectSnapshot(projectId, {
                formatChecking: false,
                formatCheckProgress: null,
                formatCheckError: latestCheck.error,
              });
              setFormatChecking(false);
              setFormatCheckProgress(null);
              setFormatCheckError(latestCheck.error);
            } else {
              patchProjectSnapshot(projectId, { formatChecking: false, formatCheckProgress: null });
              setFormatChecking(false);
              setFormatCheckProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.formatChecking || snap?.formatCheckProgress) {
              patchProjectSnapshot(projectId, { formatChecking: false, formatCheckProgress: null });
              setFormatChecking(false);
              setFormatCheckProgress(null);
            }
          }
        }

        // 2. 恢复或展示后台已完成的导出任务
        const activeExport = activeTasks.find((t) => t.task_type === 'project_export');
        if (activeExport?.task_id) {
          const kind = mapExportTypeToKind(activeExport.meta?.export_type);
          const initProg: ExportTaskProgressState = {
            taskId: activeExport.task_id,
            progress: typeof activeExport.progress === 'number' ? activeExport.progress : 0.15,
            message: activeExport.progress_message || '正在后台导出标书交付文件...',
            elapsedSeconds: typeof activeExport.elapsed_seconds === 'number' ? activeExport.elapsed_seconds : 0,
            exportType: mapKindToExportType(kind),
          };
          void pollProjectExportTask(projectId, seq, activeExport.task_id, kind, true, initProg);
        } else {
          const latestExport = latestByType.project_export;
          if (latestExport?.task_id) {
            if (latestExport.status === 'completed' && latestExport.success) {
              try {
                const full = await tasksApi.get(latestExport.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const body = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : {}) as Record<string, unknown>;
                const exportType = mapKindToExportType(mapExportTypeToKind(body.export_type || latestExport.meta?.export_type));
                const proj = useAppStore.getState().projects.find((p) => p.id === projectId);
                const ext = exportType === 'pdf' ? 'pdf' : exportType === 'package' ? 'zip' : 'docx';
                const filename = String(body.filename || `${proj?.name || '投标文件'}.${ext}`);
                const wasUnconsumed = !useTaskStore.getState().isTaskConsumed(latestExport.task_id);
                useTaskStore.getState().markTaskConsumed(latestExport.task_id);
                const readyInfo: ReadyExportDownloadState = {
                  taskId: latestExport.task_id,
                  projectId,
                  exportType,
                  filename,
                  fromBackground: wasUnconsumed,
                };
                patchProjectSnapshot(projectId, {
                  exportingType: null,
                  exportTaskProgress: null,
                  readyExportDownload: readyInfo,
                });
                setExportingType(null);
                setExportTaskProgress(null);
                setReadyExportDownload(readyInfo);
                if (wasUnconsumed) {
                  void useAppStore.getState().refreshProjects().catch(() => undefined);
                }
              } catch {
                // 忽略
              }
            } else if (
              latestExport.status === 'failed' &&
              latestExport.error &&
              !useTaskStore.getState().isTaskConsumed(latestExport.task_id)
            ) {
              useTaskStore.getState().markTaskConsumed(latestExport.task_id);
              const errMsg = { type: 'error' as const, text: latestExport.error };
              patchProjectSnapshot(projectId, {
                exportingType: null,
                exportTaskProgress: null,
                exportMsg: errMsg,
              });
              setExportingType(null);
              setExportTaskProgress(null);
              setExportMsg(errMsg);
            } else {
              patchProjectSnapshot(projectId, { exportingType: null, exportTaskProgress: null });
              setExportingType(null);
              setExportTaskProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.exportingType || snap?.exportTaskProgress) {
              patchProjectSnapshot(projectId, { exportingType: null, exportTaskProgress: null });
              setExportingType(null);
              setExportTaskProgress(null);
            }
          }
        }

        // 3. 恢复或消费 AI 智能分册后台任务
        const activeVolumePlan = activeTasks.find((t) => t.task_type === 'volume_plan');
        if (activeVolumePlan?.task_id) {
          const initProg: ExportTaskProgressState = {
            taskId: activeVolumePlan.task_id,
            progress: typeof activeVolumePlan.progress === 'number' ? activeVolumePlan.progress : 0.15,
            message: activeVolumePlan.progress_message || '正在后台执行 AI 智能分册...',
            elapsedSeconds: typeof activeVolumePlan.elapsed_seconds === 'number' ? activeVolumePlan.elapsed_seconds : 0,
          };
          void pollVolumePlanTask(projectId, seq, activeVolumePlan.task_id, initProg);
        } else {
          const latestVolumePlan = latestByType.volume_plan;
          if (latestVolumePlan?.task_id && !useTaskStore.getState().isTaskConsumed(latestVolumePlan.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestVolumePlan.task_id);
            if (latestVolumePlan.status === 'completed') {
              try {
                const full = await tasksApi.get(latestVolumePlan.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const body = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : {}) as Partial<PlanVolumesResponse>;
                applyAiVolumePlanResult(projectId, seq, body, { silentToast: true });
              } catch {
                // 忽略
              }
            } else if (latestVolumePlan.status === 'failed' && latestVolumePlan.error) {
              patchProjectSnapshot(projectId, { aiVolumePlanning: false, aiVolumePlanProgress: null });
              setAiVolumePlanning(false);
              setAiVolumePlanProgress(null);
              setAiVolumePlanError(latestVolumePlan.error);
            } else {
              patchProjectSnapshot(projectId, { aiVolumePlanning: false, aiVolumePlanProgress: null });
              setAiVolumePlanning(false);
              setAiVolumePlanProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.aiVolumePlanning || snap?.aiVolumePlanProgress) {
              patchProjectSnapshot(projectId, { aiVolumePlanning: false, aiVolumePlanProgress: null });
              setAiVolumePlanning(false);
              setAiVolumePlanProgress(null);
            }
          }
        }

        // 4. 恢复或消费分册独立导出后台任务
        const activeVolumeExport = activeTasks.find((t) => t.task_type === 'volume_export');
        if (activeVolumeExport?.task_id) {
          const tpl = String(activeVolumeExport.meta?.template || DEFAULT_TEMPLATE_NAME);
          const initProg: ExportTaskProgressState = {
            taskId: activeVolumeExport.task_id,
            progress: typeof activeVolumeExport.progress === 'number' ? activeVolumeExport.progress : 0.12,
            message: activeVolumeExport.progress_message || '正在后台逐册导出独立分册...',
            elapsedSeconds: typeof activeVolumeExport.elapsed_seconds === 'number' ? activeVolumeExport.elapsed_seconds : 0,
          };
          void pollVolumeExportTask(projectId, seq, activeVolumeExport.task_id, tpl, initProg);
        } else {
          const latestVolumeExport = latestByType.volume_export;
          if (latestVolumeExport?.task_id && !useTaskStore.getState().isTaskConsumed(latestVolumeExport.task_id)) {
            useTaskStore.getState().markTaskConsumed(latestVolumeExport.task_id);
            if (latestVolumeExport.status === 'completed') {
              try {
                const full = await tasksApi.get(latestVolumeExport.task_id);
                if (!isSameProjectContext(projectId, seq)) return;
                const data = (full.data?.result && typeof full.data.result === 'object'
                  ? full.data.result
                  : null) as ExtendedExportVolumesResponse | null;
                patchProjectSnapshot(projectId, {
                  volumeExporting: false,
                  volumeExportProgress: null,
                  volumeExportResult: data,
                  volumeExportError: '',
                });
                setVolumeExporting(false);
                setVolumeExportProgress(null);
                setVolumeExportResult(data);
                setVolumeExportError('');
                void useAppStore.getState().refreshProjects().catch(() => undefined);
              } catch {
                // 忽略
              }
            } else if (latestVolumeExport.status === 'failed' && latestVolumeExport.error) {
              patchProjectSnapshot(projectId, {
                volumeExporting: false,
                volumeExportProgress: null,
                volumeExportError: latestVolumeExport.error,
              });
              setVolumeExporting(false);
              setVolumeExportProgress(null);
              setVolumeExportError(latestVolumeExport.error);
            } else {
              patchProjectSnapshot(projectId, { volumeExporting: false, volumeExportProgress: null });
              setVolumeExporting(false);
              setVolumeExportProgress(null);
            }
          } else {
            const snap = useTaskStore
              .getState()
              .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(projectId));
            if (snap?.volumeExporting || snap?.volumeExportProgress) {
              patchProjectSnapshot(projectId, { volumeExporting: false, volumeExportProgress: null });
              setVolumeExporting(false);
              setVolumeExportProgress(null);
            }
          }
        }
      } catch {
        // 忽略任务探测失败
      }
    },
    [
      applyAiVolumePlanResult,
      isSameProjectContext,
      patchProjectSnapshot,
      pollProjectExportTask,
      pollProjectFormatCheckTask,
      pollVolumeExportTask,
      pollVolumePlanTask,
    ],
  );

  useEffect(() => {
    const seq = ++projectSeqRef.current;
    readinessSeqRef.current += 1;
    formatPollTokenRef.current += 1;
    exportPollTokenRef.current += 1;
    volumePlanPollTokenRef.current += 1;
    volumeExportPollTokenRef.current += 1;
    volumeSaveSeqRef.current += 1;
    if (volumeSaveTimerRef.current !== null) {
      window.clearTimeout(volumeSaveTimerRef.current);
      volumeSaveTimerRef.current = null;
    }
    volumePlanHydratedProjectRef.current = '';
    const snap = selectedProjectId
      ? useTaskStore.getState().getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(selectedProjectId))
      : undefined;
    const projName = useAppStore.getState().projects.find((p) => p.id === selectedProjectId)?.name || '';
    chaptersOwnerProjectIdRef.current = '';
    setChapters([]);
    setChaptersLoaded(false);
    setChaptersOwnerProjectId('');
    setChaptersError('');
    setCoverConfig({ ...DEFAULT_COVER_CONFIG });
    setCoverDirty(false);
    setCoverSaving(Boolean(snap?.coverSaving));
    setCoverMsg(snap?.coverMsg ?? null);
    setCoverTemplateLoaded(false);
    setExportTemplate(DEFAULT_TEMPLATE_NAME);
    setExportingType(snap?.exportingType ?? null);
    setExportTaskProgress(snap?.exportTaskProgress ?? null);
    setReadyExportDownload(snap?.readyExportDownload ?? null);
    setExportMsg(snap?.exportMsg ?? null);
    setMarkingCompleted(Boolean(snap?.markingCompleted));
    setVolumeExporting(Boolean(snap?.volumeExporting));
    setVolumeExportProgress(snap?.volumeExportProgress ?? null);
    setVolumeIncludePdf(Boolean(snap?.volumeIncludePdf));
    setVolumeExportResult(snap?.volumeExportResult ?? null);
    setVolumeExportError(snap?.volumeExportError || '');
    setVolumeDownloadingKey(null);
    volumeInitRef.current = { projectId: '', chapterSignature: '' };
    setVolumeGroups([]);
    setVolumeGroupHistory(Array.isArray(snap?.volumeGroupHistory) ? snap.volumeGroupHistory : []);
    setVolumePlanOrigin(snap?.volumePlanOrigin || 'none');
    setVolumePlanSaving(false);
    setVolumePlanSavedAt(snap?.volumePlanSavedAt || '');
    setVolumePlanSaveError('');
    setVolumePlanContext(null);
    setVolumePlanContextLoading(false);
    setShowTenderVolumeDetails(false);
    setAiVolumeInstruction(snap?.aiVolumeInstruction || '');
    setAiVolumeTargetCount(snap?.aiVolumeTargetCount || AI_VOLUME_COUNT_AUTO);
    setAiVolumePlanning(Boolean(snap?.aiVolumePlanning));
    setAiVolumePlanProgress(snap?.aiVolumePlanProgress ?? null);
    setAiVolumePlanError('');
    setAiVolumePlanSummary(snap?.aiVolumePlanSummary || '');
    setAiVolumePlanIsRefinement(Boolean(snap?.aiVolumePlanIsRefinement));
    setAiVolumePlanAppliedTender(Boolean(snap?.aiVolumePlanAppliedTender));
    setAiVolumePlanAppliedUser(Boolean(snap?.aiVolumePlanAppliedUser));
    setAiVolumePlanWarnings(Array.isArray(snap?.aiVolumePlanWarnings) ? snap.aiVolumePlanWarnings : []);
    setAiTemplateRecommendation(snap?.aiTemplateRecommendation ?? null);
    setTemplateSaveError('');
    setFormatChecking(Boolean(snap?.formatChecking));
    setFormatCheckProgress(snap?.formatCheckProgress ?? null);
    setFormatCheckResult(snap?.formatCheckResult ?? null);
    setFormatCheckError(snap?.formatCheckError || '');
    setSelfcheckGate({ loaded: false, canSubmit: null, blockingReasons: [], manualConfirmRequired: 0 });
    setAckRiskBeforeExport(false);
    setSelectedProfileId('');
    setEnableWatermark(true);
    setWatermarkText(getDefaultWatermarkText(projName));
    setBindingDirty(false);
    setBindingLoaded(false);
    setBindingSaving(false);
    setBindingMsg(null);
    setExportReadiness(null);
    setReadinessLoading(false);
    setReadinessError('');
    setAllowExpiredCerts(false);
    void loadChapters(selectedProjectId, seq);
    void loadCoverAndTemplate(selectedProjectId, seq);
    void loadCompanyBinding(selectedProjectId, seq);
    void loadSelfcheckGate(selectedProjectId, seq);
    void restoreProjectExportTasks(selectedProjectId, seq);
  }, [
    selectedProjectId,
    loadChapters,
    loadCoverAndTemplate,
    loadCompanyBinding,
    loadSelfcheckGate,
    restoreProjectExportTasks,
  ]);

  const readyChapterCount = chapters.filter(isChapterGenerated).length;
  const draftContentChapterCount = chapters.filter(hasChapterDraftContent).length;

  // 项目与导出样式模板就绪后，拉取招标分册要求、建议样式模板与模板合规提示
  useEffect(() => {
    if (!selectedProjectId || !coverTemplateLoaded) {
      return;
    }
    void loadVolumePlanContext(selectedProjectId, exportTemplate);
  }, [selectedProjectId, coverTemplateLoaded, exportTemplate, loadVolumePlanContext]);

  // 章节列表就绪或变化时，仅恢复已生成的分册方案并过滤失效章节（初始不自动铺出预设列表）
  useEffect(() => {
    if (
      !selectedProjectId ||
      !chaptersLoaded ||
      chaptersOwnerProjectId !== selectedProjectId ||
      chaptersOwnerProjectIdRef.current !== selectedProjectId
    ) {
      return;
    }
    const chapterSignature = chapters.map((c) => `${c.id}:${c.title}`).join('|');
    const validIds = new Set(chapters.map((c) => c.id));

    if (volumeInitRef.current.projectId !== selectedProjectId) {
      volumeInitRef.current = { projectId: selectedProjectId, chapterSignature };
      if (chapters.length === 0) {
        setVolumeGroups([]);
        setVolumePlanOrigin('none');
        return;
      }
      const snap = useTaskStore
        .getState()
        .getPageSnapshot<ExportProjectSnapshot>(getExportSnapshotKey(selectedProjectId));
      if (Array.isArray(snap?.volumeGroups) && snap.volumeGroups.length > 0) {
        const snapTotalChapterIds = snap.volumeGroups.reduce(
          (sum, g) => sum + (Array.isArray(g.chapterIds) ? g.chapterIds.length : 0),
          0,
        );
        const seen = new Set<string>();
        const reconciled = snap.volumeGroups.map((g, idx) => {
          const filtered = (Array.isArray(g.chapterIds) ? g.chapterIds : []).filter((id) => {
            if (!validIds.has(id) || seen.has(id)) return false;
            seen.add(id);
            return true;
          });
          return {
            id: g.id || `vol-restored-${idx + 1}`,
            title: typeof g.title === 'string' ? g.title : `第${idx + 1}分册`,
            chapterIds: filtered,
            ...(typeof g.reason === 'string' && g.reason.trim() ? { reason: g.reason.trim() } : {}),
          };
        });
        if (snapTotalChapterIds === 0 || seen.size > 0) {
          setVolumeGroups(reconciled);
          setVolumePlanOrigin(snap.volumePlanOrigin && snap.volumePlanOrigin !== 'none' ? snap.volumePlanOrigin : 'custom');
          return;
        }
      }
      setVolumeGroups([]);
      setVolumePlanOrigin('none');
      return;
    }

    if (volumeInitRef.current.chapterSignature !== chapterSignature) {
      volumeInitRef.current.chapterSignature = chapterSignature;
      if (chapters.length === 0) {
        setVolumeGroups([]);
        setVolumePlanOrigin('none');
        return;
      }
      const current = volumeConfigRef.current;
      if (current.groups.length === 0) {
        return;
      }
      const prevTotalIds = current.groups.reduce((sum, g) => sum + g.chapterIds.length, 0);
      const seen = new Set<string>();
      const reconciled = current.groups.map((g) => ({
        ...g,
        chapterIds: g.chapterIds.filter((id) => {
          if (!validIds.has(id) || seen.has(id)) return false;
          seen.add(id);
          return true;
        }),
      }));
      if (prevTotalIds > 0 && seen.size === 0) {
        setVolumeGroups([]);
        setVolumePlanOrigin('none');
      } else {
        setVolumeGroups(reconciled);
      }
    }
  }, [selectedProjectId, chaptersLoaded, chaptersOwnerProjectId, chapters]);

  // 服务端上下文返回后，若数据库存在已保存分册方案且当前尚未加载分组，自动恢复（刷新/重启不丢）
  useEffect(() => {
    if (
      !selectedProjectId ||
      !chaptersLoaded ||
      chaptersOwnerProjectId !== selectedProjectId ||
      !volumePlanContext ||
      volumePlanContext.project_id !== selectedProjectId
    ) {
      return;
    }
    if (volumePlanHydratedProjectRef.current === selectedProjectId) {
      return;
    }
    volumePlanHydratedProjectRef.current = selectedProjectId;

    const saved = volumePlanContext.saved_volume_plan;
    if (!saved || !Array.isArray(saved.volume_groups) || saved.volume_groups.length === 0) {
      return;
    }
    if (volumeConfigRef.current.groups.length > 0) {
      if (saved.updated_at) {
        setVolumePlanSavedAt(saved.updated_at);
        patchProjectSnapshot(selectedProjectId, { volumePlanSavedAt: saved.updated_at });
      }
      return;
    }

    const validIds = new Set(chapters.map((c) => c.id));
    const seen = new Set<string>();
    const restoredGroups: EditableVolumeGroup[] = saved.volume_groups
      .map((g, idx) => {
        const chapterIds = (Array.isArray(g.chapter_ids) ? g.chapter_ids : []).filter((id) => {
          if (!validIds.has(id) || seen.has(id)) return false;
          seen.add(id);
          return true;
        });
        volumeGroupSeqRef.current += 1;
        return {
          id: `vol-saved-${Date.now()}-${volumeGroupSeqRef.current}-${idx + 1}`,
          title: (g.title || '').trim() || `第${idx + 1}分册`,
          chapterIds,
          ...(typeof g.reason === 'string' && g.reason.trim() ? { reason: g.reason.trim() } : {}),
        };
      })
      .filter((g) => g.chapterIds.length > 0);

    if (restoredGroups.length === 0) return;

    const restoredOrigin: VolumePlanOrigin = saved.origin === 'ai' ? 'ai' : 'custom';
    const restoredSummary = (saved.basis_summary || '').trim();
    const restoredWarnings = Array.isArray(saved.warnings) ? saved.warnings : [];
    const restoredTplRec = saved.template_recommendation ?? null;
    const restoredSavedAt = String(saved.updated_at || '');

    setVolumeGroups(restoredGroups);
    setVolumePlanOrigin(restoredOrigin);
    setVolumePlanSavedAt(restoredSavedAt);
    setAiVolumePlanSummary(restoredSummary);
    setAiVolumePlanIsRefinement(Boolean(saved.is_refinement));
    setAiVolumePlanAppliedTender(Boolean(saved.applied_tender_requirements));
    setAiVolumePlanAppliedUser(Boolean(saved.applied_user_instruction));
    setAiVolumePlanWarnings(restoredWarnings);
    if (restoredTplRec) {
      setAiTemplateRecommendation(restoredTplRec);
    }

    patchProjectSnapshot(selectedProjectId, {
      volumeGroups: restoredGroups,
      volumePlanOrigin: restoredOrigin,
      volumePlanSavedAt: restoredSavedAt,
      aiVolumePlanSummary: restoredSummary,
      aiVolumePlanIsRefinement: Boolean(saved.is_refinement),
      aiVolumePlanAppliedTender: Boolean(saved.applied_tender_requirements),
      aiVolumePlanAppliedUser: Boolean(saved.applied_user_instruction),
      aiVolumePlanWarnings: restoredWarnings,
      ...(restoredTplRec ? { aiTemplateRecommendation: restoredTplRec } : {}),
    });
  }, [selectedProjectId, chaptersLoaded, chaptersOwnerProjectId, chapters, volumePlanContext, patchProjectSnapshot]);

  // 当项目、章节、模板与企业档案绑定就绪后，自动运行统一导出前完整性、企业资料与暗标合规核验
  useEffect(() => {
    if (!selectedProjectId || !bindingLoaded || !coverTemplateLoaded || !chaptersLoaded) {
      return;
    }
    if (chapters.length === 0 && draftContentChapterCount === 0) {
      setExportReadiness(null);
      setReadinessError('');
      setReadinessLoading(false);
      return;
    }
    void loadExportReadiness(selectedProjectId, exportTemplate, selectedProfileId);
  }, [
    selectedProjectId,
    bindingLoaded,
    coverTemplateLoaded,
    chaptersLoaded,
    chapters.length,
    readyChapterCount,
    draftContentChapterCount,
    exportTemplate,
    selectedProfileId,
    loadExportReadiness,
  ]);

  const selectedProjectName = projects.find((p) => p.id === selectedProjectId)?.name || '';

  useEffect(() => {
    if (!selectedProjectName || bindingDirty) return;
    if (watermarkText === getDefaultWatermarkText('')) {
      setWatermarkText(getDefaultWatermarkText(selectedProjectName));
    }
  }, [selectedProjectName, bindingDirty, watermarkText]);

  // 后台进行中的导出/版式预检/封面保存在切 Tab 重挂后完成时，实时同步最新快照到界面
  useEffect(() => {
    if (!selectedProjectId || !exportSnapshot) return;
    if ('formatChecking' in exportSnapshot) {
      setFormatChecking(Boolean(exportSnapshot.formatChecking));
    }
    if ('formatCheckProgress' in exportSnapshot) {
      setFormatCheckProgress(exportSnapshot.formatCheckProgress ?? null);
    }
    if ('formatCheckError' in exportSnapshot) {
      setFormatCheckError(exportSnapshot.formatCheckError || '');
    }
    if ('formatCheckResult' in exportSnapshot) {
      setFormatCheckResult(exportSnapshot.formatCheckResult ?? null);
    }
    if ('exportingType' in exportSnapshot) {
      setExportingType(exportSnapshot.exportingType ?? null);
    }
    if ('exportTaskProgress' in exportSnapshot) {
      setExportTaskProgress(exportSnapshot.exportTaskProgress ?? null);
    }
    if ('readyExportDownload' in exportSnapshot) {
      setReadyExportDownload(exportSnapshot.readyExportDownload ?? null);
    }
    if ('exportMsg' in exportSnapshot) {
      setExportMsg(exportSnapshot.exportMsg ?? null);
    }
    if ('coverSaving' in exportSnapshot) {
      setCoverSaving(Boolean(exportSnapshot.coverSaving));
    }
    if ('coverMsg' in exportSnapshot) {
      setCoverMsg(exportSnapshot.coverMsg ?? null);
    }
    if ('markingCompleted' in exportSnapshot) {
      setMarkingCompleted(Boolean(exportSnapshot.markingCompleted));
    }
    if ('volumeExporting' in exportSnapshot) {
      setVolumeExporting(Boolean(exportSnapshot.volumeExporting));
    }
    if ('volumeExportProgress' in exportSnapshot) {
      setVolumeExportProgress(exportSnapshot.volumeExportProgress ?? null);
    }
    if ('volumeIncludePdf' in exportSnapshot) {
      setVolumeIncludePdf(Boolean(exportSnapshot.volumeIncludePdf));
    }
    if ('volumeExportResult' in exportSnapshot) {
      setVolumeExportResult(exportSnapshot.volumeExportResult ?? null);
    }
    if ('volumeExportError' in exportSnapshot) {
      setVolumeExportError(exportSnapshot.volumeExportError || '');
    }
    if ('aiVolumePlanning' in exportSnapshot) {
      setAiVolumePlanning(Boolean(exportSnapshot.aiVolumePlanning));
    }
    if ('aiVolumePlanProgress' in exportSnapshot) {
      setAiVolumePlanProgress(exportSnapshot.aiVolumePlanProgress ?? null);
    }
    if ('volumePlanSavedAt' in exportSnapshot && exportSnapshot.volumePlanSavedAt !== undefined) {
      setVolumePlanSavedAt(exportSnapshot.volumePlanSavedAt || '');
    }
  }, [selectedProjectId, exportSnapshot]);

  const updateCoverField = <K extends keyof BidCoverConfig>(key: K, value: BidCoverConfig[K]) => {
    setCoverConfig((prev) => ({ ...prev, [key]: value }));
    setCoverDirty(true);
  };

  const saveCoverIfDirty = async (reqProjectId: string, reqSeq: number): Promise<boolean> => {
    if (!coverDirty) return true;
    const payload = { ...coverConfig };
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    if (isSameProjectContext(reqProjectId, reqSeq)) {
      setCoverSaving(true);
      setCoverMsg(null);
    }
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, payload);
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      }
      setCoverDirty(false);
      return true;
    } catch (e) {
      const msg = getApiErrorMessage(e, '自动保存封面配置失败，已中止操作');
      const errCoverMsg = { type: 'error' as const, text: msg };
      const errExportMsg = { type: 'error' as const, text: `封面配置未保存：${msg}` };
      patchProjectSnapshot(reqProjectId, {
        coverSaving: false,
        coverMsg: errCoverMsg,
        exportMsg: errExportMsg,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverMsg(errCoverMsg);
        setExportMsg(errExportMsg);
      }
      return false;
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleSaveCover = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const payload = { ...coverConfig };
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    setCoverSaving(true);
    setCoverMsg(null);
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, payload);
      const okMsg = {
        type: 'success' as const,
        text: '投标封面配置已保存，导出 Word / PDF / ZIP 时将自动套用三节正式封面。',
      };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: okMsg });
      if (!isSameProjectContext(reqProjectId, reqSeq)) return;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      }
      setCoverDirty(false);
      setCoverMsg(okMsg);
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '保存封面配置失败') };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleOpenTemplateSettings = (targetTemplate?: string) => {
    const tpl = (targetTemplate ?? exportTemplate)?.trim();
    if (tpl && tpl !== 'none') {
      navigate(`/settings?tab=templates&template=${encodeURIComponent(tpl)}`);
    } else {
      navigate('/settings?tab=templates');
    }
  };

  const persistProjectBinding = useCallback(
    async (
      reqProjectId: string,
      reqSeq: number,
      nextProfileId: string,
      nextWmEnabled: boolean,
      nextWmText: string,
      successNote?: string,
    ): Promise<boolean> => {
      if (!reqProjectId) return true;
      const projName = useAppStore.getState().projects.find((p) => p.id === reqProjectId)?.name || '';
      const resolvedText = nextWmText.trim() || getDefaultWatermarkText(projName);
      setBindingSaving(true);
      setBindingMsg(null);
      try {
        await projectCompanyApi.saveProjectBinding(reqProjectId, {
          company_profile_id: nextProfileId || '',
          export_watermark: {
            enabled: nextWmEnabled,
            text: resolvedText,
          },
        });
        if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
        setWatermarkText(resolvedText);
        setBindingDirty(false);
        if (successNote) {
          setBindingMsg({ type: 'success', text: successNote });
        }
        return true;
      } catch (e) {
        if (!isSameProjectContext(reqProjectId, reqSeq)) return false;
        setBindingMsg({
          type: 'error',
          text: getApiErrorMessage(e, '保存企业档案与水印配置失败'),
        });
        return false;
      } finally {
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setBindingSaving(false);
        }
      }
    },
    [isSameProjectContext],
  );

  const saveBindingIfDirty = async (reqProjectId: string, reqSeq: number): Promise<boolean> => {
    if (!bindingDirty) return true;
    return persistProjectBinding(
      reqProjectId,
      reqSeq,
      selectedProfileId,
      enableWatermark,
      watermarkText,
    );
  };

  const handleSelectCompanyProfile = async (nextProfileId: string) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setSelectedProfileId(nextProfileId);
    setAllowExpiredCerts(false);
    await persistProjectBinding(reqProjectId, reqSeq, nextProfileId, enableWatermark, watermarkText);
  };

  const handleToggleWatermark = async (nextEnabled: boolean) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setEnableWatermark(nextEnabled);
    await persistProjectBinding(reqProjectId, reqSeq, selectedProfileId, nextEnabled, watermarkText);
  };

  const handleSaveWatermarkText = async (overrideText?: string) => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const targetText = overrideText ?? watermarkText;
    await persistProjectBinding(
      reqProjectId,
      reqSeq,
      selectedProfileId,
      enableWatermark,
      targetText,
      '证照动态水印文案已保存',
    );
  };

  // source 标明从哪张卡片触发，回填结果只在该卡片内提示一次
  const handleApplyProfileToCover = async (source: 'binding' | 'cover') => {
    if (!selectedProjectId) return;
    const profile =
      companyProfiles.find((p) => p.id === selectedProfileId) ||
      companyProfiles.find((p) => p.is_default) ||
      null;
    if (!profile) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const nextCover = applyProfileToCover(coverConfig, profile);
    setCoverConfig(nextCover);
    setCoverDirty(false);
    setCoverSaving(true);
    setCoverMsg(null);
    setBindingMsg(null);
    patchProjectSnapshot(reqProjectId, { coverSaving: true, coverMsg: null });
    try {
      const res = await formatApi.saveProjectCover(reqProjectId, nextCover);
      if (!isSameProjectContext(reqProjectId, reqSeq)) return;
      if (res.data?.cover) {
        setCoverConfig({
          bidder_name: res.data.cover.bidder_name || '',
          legal_rep: res.data.cover.legal_rep || '',
          authorized_rep: res.data.cover.authorized_rep || '',
          project_code: res.data.cover.project_code || '',
          lot_no: res.data.cover.lot_no || '',
          bid_date: res.data.cover.bid_date || '',
          copy_type: res.data.cover.copy_type || '正本',
        });
      }
      const okMsg = {
        type: 'success' as const,
        text: `已将「${profile.name}」的投标人名称、法定代表人和授权代表回填到封面并保存`,
      };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: source === 'cover' ? okMsg : null });
      if (source === 'cover') {
        setCoverMsg(okMsg);
      } else {
        setBindingMsg(okMsg);
      }
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '一键回填并保存封面失败') };
      patchProjectSnapshot(reqProjectId, { coverSaving: false, coverMsg: source === 'cover' ? errMsg : null });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverDirty(true);
        if (source === 'cover') {
          setCoverMsg(errMsg);
        } else {
          setBindingMsg(errMsg);
        }
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { coverSaving: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setCoverSaving(false);
      }
    }
  };

  const handleSelectExportTemplate = async (nextTpl: string) => {
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    setExportTemplate(nextTpl);
    setAllowExpiredCerts(false);
    setExportMsg(null);
    setTemplateSaveError('');
    if (reqProjectId) {
      patchProjectSnapshot(reqProjectId, { exportMsg: null });
    }
    if (!reqProjectId) return;
    try {
      await formatApi.saveProjectExportTemplate(reqProjectId, nextTpl);
    } catch (e) {
      // 保存失败不阻断本次导出选择，但要告知下次进入会恢复为原样式模板
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setTemplateSaveError(
          `未能保存为项目默认样式模板（${getApiErrorMessage(e, '请稍后重试')}），本次导出仍按当前选择执行，下次进入会恢复原样式模板。`,
        );
      }
    }
  };

  const handleProjectFormatCheck = async () => {
    if (!selectedProjectId) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqTemplate = exportTemplate;
    const reqCopyType = coverConfig.copy_type || '正本';
    setFormatCheckError('');
    setFormatCheckResult(null);
    patchProjectSnapshot(reqProjectId, {
      formatCheckError: '',
      formatCheckResult: null,
      formatCheckProgress: null,
    });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    patchProjectSnapshot(reqProjectId, {
      formatChecking: true,
      formatCheckError: '',
      formatCheckResult: null,
    });
    setFormatChecking(true);
    try {
      const res = await formatApi.checkProjectFormat(
        reqProjectId,
        {
          template: reqTemplate,
          copy_type: reqCopyType,
        },
        { asyncMode: true },
      );
      if (res.data?.task_id) {
        const taskId = res.data.task_id;
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'project_format_check',
          status: (res.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.12,
          progress_message: '正在汇总项目章节与封面配置...',
          project_id: reqProjectId,
          meta: { template: reqTemplate },
        });
        const initProg: ExportTaskProgressState = {
          taskId,
          progress: 0.12,
          message: '正在汇总项目章节与封面配置...',
          elapsedSeconds: 0,
        };
        await pollProjectFormatCheckTask(reqProjectId, reqSeq, taskId, reqTemplate, initProg);
        return;
      }

      if (res.data?.success === false) {
        const errText = res.data.error || '版式合规预检失败';
        patchProjectSnapshot(reqProjectId, {
          formatChecking: false,
          formatCheckProgress: null,
          formatCheckError: errText,
          formatCheckResult: null,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setFormatCheckError(errText);
          setFormatChecking(false);
        }
        return;
      }
      const nextResult = parseFormatCheckResultPayload(
        (res.data || {}) as Record<string, unknown>,
        reqTemplate,
      );
      patchProjectSnapshot(reqProjectId, {
        formatChecking: false,
        formatCheckProgress: null,
        formatCheckError: '',
        formatCheckResult: nextResult,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setFormatCheckResult(nextResult);
        setFormatChecking(false);
      }
    } catch (e) {
      const errText = getApiErrorMessage(e, '版式合规预检失败');
      patchProjectSnapshot(reqProjectId, {
        formatChecking: false,
        formatCheckProgress: null,
        formatCheckError: errText,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setFormatCheckError(errText);
        setFormatChecking(false);
        setFormatCheckProgress(null);
      }
    }
  };

  const handleExportProjectFile = async (
    kind: 'docx' | 'pdf' | 'zip',
    options?: { isDraft?: boolean },
  ) => {
    if (!selectedProjectId) return;
    const isDraft = Boolean(options?.isDraft);
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqTemplate = exportTemplate;
    const copyType = coverConfig.copy_type || '正本';
    const exportType = mapKindToExportType(kind);
    const isDarkBidExport = reqTemplate === '技术标暗标';
    const projName = useAppStore.getState().projects.find((p) => p.id === reqProjectId)?.name || '';
    const resolvedWatermarkText = watermarkText.trim() || getDefaultWatermarkText(projName);
    const exportVersion = exportReadiness?.export_version;
    const exportAssemblyOptions = {
      company_profile_id: !isDarkBidExport && selectedProfileId ? selectedProfileId : undefined,
      enable_watermark: !isDarkBidExport ? enableWatermark : false,
      watermark_text: !isDarkBidExport && enableWatermark ? resolvedWatermarkText : undefined,
      allow_expired_certs: isDraft ? true : allowExpiredCerts,
    };

    setExportMsg(null);
    patchProjectSnapshot(reqProjectId, { exportMsg: null, exportTaskProgress: null });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    const bindingSavedOk = await saveBindingIfDirty(reqProjectId, reqSeq);
    if (!bindingSavedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    patchProjectSnapshot(reqProjectId, { exportingType: kind, exportMsg: null });
    setExportingType(kind);

    // 优先走后端异步导出任务接口（实时进度条 + 后台完成后保留下载入口）
    try {
      const taskBody: Record<string, unknown> = {
        template: reqTemplate || '通用标准标书',
        copy_type: copyType,
        include_pdf: true,
        is_draft: isDraft,
      };
      if (exportAssemblyOptions.company_profile_id) {
        taskBody.company_profile_id = exportAssemblyOptions.company_profile_id;
      }
      if (typeof exportAssemblyOptions.enable_watermark === 'boolean') {
        taskBody.enable_watermark = exportAssemblyOptions.enable_watermark;
      }
      if (exportAssemblyOptions.watermark_text) {
        taskBody.watermark_text = exportAssemblyOptions.watermark_text;
      }
      if (exportAssemblyOptions.allow_expired_certs) {
        taskBody.allow_expired_certs = true;
      }
      if (exportVersion) {
        taskBody.export_version = exportVersion;
      }
      const startRes = isDraft || exportVersion
        ? await api.post<{ task_id: string; task_type: string; status: string; already_running?: boolean }>(
            `/generate/${encodeURIComponent(reqProjectId)}/export-task/${exportType}`,
            taskBody,
          )
        : await generateApi.startExportTask(reqProjectId, exportType, reqTemplate, {
            copy_type: copyType,
            include_pdf: true,
            ...exportAssemblyOptions,
          });
      const taskId = startRes.data?.task_id;
      if (taskId) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: taskId,
          task_type: 'project_export',
          status: (startRes.data.status as BackgroundTaskResponse['status']) || 'running',
          progress: 0.12,
          progress_message: isDraft ? '正在组装草稿版本标书...' : '正在读取封面、企业档案与目录配置...',
          project_id: reqProjectId,
          meta: { export_type: exportType, template: reqTemplate, is_draft: isDraft },
        });
        const initProg: ExportTaskProgressState = {
          taskId,
          progress: 0.12,
          message: isDraft ? '正在组装草稿版本标书...' : '正在读取封面、企业档案与目录配置...',
          elapsedSeconds: 0,
          exportType,
        };
        await pollProjectExportTask(reqProjectId, reqSeq, taskId, kind, true, initProg);
        return;
      }
    } catch (asyncErr) {
      const status = (asyncErr as { response?: { status?: number } })?.response?.status;
      if (status !== 404 && status !== 405 && status !== 501) {
        const errText = getApiErrorMessage(asyncErr, '启动导出任务失败');
        const errMsg = { type: 'error' as const, text: errText };
        patchProjectSnapshot(reqProjectId, {
          exportingType: null,
          exportTaskProgress: null,
          exportMsg: errMsg,
        });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setExportMsg(errMsg);
          setExportingType(null);
          setExportTaskProgress(null);
          if (errText.includes('过期') || errText.includes('拦截') || status === 400 || status === 409) {
            void loadExportReadiness(reqProjectId, reqTemplate, selectedProfileId);
          }
        }
        return;
      }
    }

    // 仅当旧版服务端未提供 /export-task 时回退同步 Blob 下载
    try {
      let res;
      if (isDraft) {
        const qs = new URLSearchParams();
        qs.set('template', reqTemplate);
        qs.set('copy_type', copyType);
        qs.set('is_draft', 'true');
        if (kind === 'zip') qs.set('include_pdf', 'true');
        if (exportAssemblyOptions.company_profile_id) {
          qs.set('company_profile_id', exportAssemblyOptions.company_profile_id);
        }
        if (typeof exportAssemblyOptions.enable_watermark === 'boolean') {
          qs.set('enable_watermark', String(exportAssemblyOptions.enable_watermark));
        }
        if (exportAssemblyOptions.watermark_text) {
          qs.set('watermark_text', exportAssemblyOptions.watermark_text);
        }
        if (exportVersion) {
          qs.set('export_version', exportVersion);
        }
        const pathSuffix = kind === 'pdf' ? 'pdf' : kind === 'zip' ? 'package' : 'docx';
        res = await api.get(`/generate/${encodeURIComponent(reqProjectId)}/export/${pathSuffix}?${qs.toString()}`, {
          responseType: 'blob',
          timeout: kind === 'docx' ? 180000 : 300000,
        });
      } else {
        res = kind === 'pdf'
          ? await generateApi.exportPdf(reqProjectId, reqTemplate, copyType, exportAssemblyOptions)
          : kind === 'zip'
            ? await generateApi.exportPackage(reqProjectId, reqTemplate, true, copyType, exportAssemblyOptions)
            : await generateApi.exportDocx(reqProjectId, reqTemplate, copyType, exportAssemblyOptions);
      }

      const mimeType = kind === 'pdf'
        ? 'application/pdf'
        : kind === 'zip'
          ? 'application/zip'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const ext = kind === 'pdf' ? 'pdf' : kind === 'zip' ? 'zip' : 'docx';

      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const proj = useAppStore.getState().projects.find((p) => p.id === reqProjectId);
      a.href = url;
      a.download = isDraft
        ? `【草稿】${proj?.name || '投标文件'}_草稿.${ext}`
        : `${proj?.name || '投标文件'}_${copyType}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);

      const stats = String(res.headers?.['x-generated-chapters'] || '');
      const [done, total] = stats.split('/');
      const kindLabel = kind === 'pdf' ? 'PDF' : kind === 'zip' ? 'ZIP 压缩包（含 Word + PDF）' : 'Word';
      const draftTag = isDraft ? '【草稿版本 · 未改项目状态】' : '';
      let text = done && total
        ? `${draftTag}${kindLabel}（${copyType}）导出成功：已包含 ${done}/${total} 章${done !== total ? '（未生成正文的章节未包含）' : ''}`
        : `${draftTag}${kindLabel}（${copyType}）导出成功`;
      const pdfPages = res.headers?.['x-pdf-pages'];
      const pdfBookmarks = res.headers?.['x-pdf-bookmarks'];
      const bundleFiles = res.headers?.['x-bundle-files'];
      if (kind === 'pdf' && pdfPages) {
        text += `，共 ${pdfPages} 页${pdfBookmarks ? ` / ${pdfBookmarks} 个书签` : ''}`;
      }
      if (kind === 'zip' && bundleFiles) {
        text += `，内含 ${bundleFiles} 个交付文件`;
      }
      text += `，文件 ${(blob.size / 1024).toFixed(0)} KB，已保存到默认下载目录`;
      const rawWarning = res.headers?.['x-format-warning'];
      if (rawWarning) {
        try { text += `。注意：${decodeURIComponent(String(rawWarning))}`; } catch { /* 忽略解码失败 */ }
      }
      const successMsg = { type: 'success' as const, text };
      patchProjectSnapshot(reqProjectId, { exportingType: null, exportMsg: successMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(successMsg);
      }
      try {
        await useAppStore.getState().refreshProjects();
      } catch {
        // 忽略项目状态刷新异常，不影响已完成导出提示
      }
    } catch (e: unknown) {
      let msg = '';
      const err = e as { response?: { status?: number; data?: unknown } };
      if (err?.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          try {
            const parsed = JSON.parse(text) as { detail?: string };
            msg = parsed.detail || text.slice(0, 200);
          } catch {
            msg = text.slice(0, 200) || `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
          }
        } catch {
          msg = `导出失败 (HTTP ${err.response?.status ?? '未知'})`;
        }
      } else {
        msg = getApiErrorMessage(e, '导出失败');
      }
      const errMsg = { type: 'error' as const, text: msg };
      patchProjectSnapshot(reqProjectId, { exportingType: null, exportMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { exportingType: null });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportingType(null);
      }
    }
  };

  const handleExportVolumes = async (options?: { isDraft?: boolean }) => {
    if (!selectedProjectId || volumeExporting) return;
    const isDraft = Boolean(options?.isDraft);
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    const reqTemplate = exportTemplate === 'none' ? DEFAULT_TEMPLATE_NAME : exportTemplate;
    const isDarkBidExport = reqTemplate === '技术标暗标';
    const projName = useAppStore.getState().projects.find((p) => p.id === reqProjectId)?.name || '';
    const resolvedWatermarkText = watermarkText.trim() || getDefaultWatermarkText(projName);
    const exportVersion = exportReadiness?.export_version;

    const validChapterIdSet = new Set(chapters.map((c) => c.id));
    const currentNonEmptyGroups = volumeGroups.filter((g) =>
      g.chapterIds.some((id) => validChapterIdSet.has(id)),
    );
    if (chapters.length > 0 && currentNonEmptyGroups.length === 0) {
      const emptyErr = '当前所有分册均未分配章节，请先为至少一个分册分配章节后再导出';
      setVolumeExportError(emptyErr);
      patchProjectSnapshot(reqProjectId, { volumeExportError: emptyErr });
      return;
    }

    const sanitizedGroups: EditableVolumeGroup[] = volumeGroups.map((g) => ({
      ...g,
      chapterIds: g.chapterIds.filter((id) => validChapterIdSet.has(id)),
    }));
    const effectiveVolumeGroups = buildExportVolumeGroupsPayload(sanitizedGroups);

    setVolumeExportError('');
    patchProjectSnapshot(reqProjectId, { volumeExportError: '' });
    const savedOk = await saveCoverIfDirty(reqProjectId, reqSeq);
    if (!savedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;
    const bindingSavedOk = await saveBindingIfDirty(reqProjectId, reqSeq);
    if (!bindingSavedOk || !isSameProjectContext(reqProjectId, reqSeq)) return;

    setVolumeExporting(true);
    setVolumeExportProgress(null);
    patchProjectSnapshot(reqProjectId, {
      volumeExporting: true,
      volumeExportProgress: null,
      volumeExportError: '',
      volumeIncludePdf,
    });
    let handedOffToPoll = false;
    try {
      const payload: ExportVolumesPayload = {
        template: reqTemplate,
        include_pdf: volumeIncludePdf,
        ...(isDraft ? { is_draft: true } : {}),
        ...(isDraft || allowExpiredCerts ? { allow_expired_certs: true } : {}),
        ...(!isDarkBidExport && selectedProfileId ? { company_profile_id: selectedProfileId } : {}),
        ...(!isDarkBidExport ? { enable_watermark: enableWatermark } : {}),
        ...(!isDarkBidExport && enableWatermark && resolvedWatermarkText
          ? { watermark_text: resolvedWatermarkText }
          : {}),
        ...(exportVersion ? { export_version: exportVersion } : {}),
        ...(effectiveVolumeGroups ? { volume_groups: effectiveVolumeGroups } : {}),
      };
      const res = await formatApi.exportVolumes(reqProjectId, payload, { asyncMode: true });
      const rawData = res.data;
      if (rawData && typeof rawData.task_id === 'string' && rawData.task_id) {
        handedOffToPoll = true;
        const initProg: ExportTaskProgressState = {
          taskId: rawData.task_id,
          progress: 0.08,
          message: rawData.already_running
            ? '正在续接后台分册导出任务...'
            : `正在准备逐册导出 ${currentNonEmptyGroups.length} 个独立分册...`,
          elapsedSeconds: 0,
        };
        useTaskStore.getState().notifyTaskStarted({
          task_id: rawData.task_id,
          task_type: 'volume_export',
          project_id: reqProjectId,
          status: 'running',
          progress: initProg.progress,
          progress_message: initProg.message,
        });
        void pollVolumeExportTask(reqProjectId, reqSeq, rawData.task_id, reqTemplate, initProg);
        return;
      }
      const data = rawData as ExtendedExportVolumesResponse;
      patchProjectSnapshot(reqProjectId, {
        volumeExporting: false,
        volumeExportProgress: null,
        volumeExportResult: data,
        volumeExportError: '',
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setVolumeExportResult(data);
        setVolumeExportError('');
      }
      void useAppStore.getState().refreshProjects().catch(() => undefined);
    } catch (e: unknown) {
      const errText = getApiErrorMessage(e, '分册独立导出失败，请稍后重试');
      patchProjectSnapshot(reqProjectId, {
        volumeExporting: false,
        volumeExportProgress: null,
        volumeExportError: errText,
      });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setVolumeExportError(errText);
        if (errText.includes('拦截') || errText.includes('过期')) {
          void loadExportReadiness(reqProjectId, reqTemplate, selectedProfileId);
        }
      }
    } finally {
      if (!handedOffToPoll) {
        patchProjectSnapshot(reqProjectId, { volumeExporting: false, volumeExportProgress: null });
        if (isSameProjectContext(reqProjectId, reqSeq)) {
          setVolumeExporting(false);
          setVolumeExportProgress(null);
        }
      }
    }
  };

  const handleDownloadVolumeFile = async (
    downloadKey: string,
    filePath: string,
    filename: string,
    mimeType: string,
    downloadUrl?: string | null,
  ) => {
    if ((!filePath && !downloadUrl) || volumeDownloadingKey) return;
    setVolumeDownloadingKey(downloadKey);
    setVolumeExportError('');
    try {
      const apiPath = downloadUrl ? resolveExportDownloadPathForApi(downloadUrl) : '';
      const res = apiPath
        ? await api.get(apiPath, { responseType: 'blob', timeout: 180000 })
        : await formatApi.download(filePath);
      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (e: unknown) {
      const errText = await getBlobApiErrorMessage(e, '下载分册文件失败，文件可能已过期，请重新执行分册导出');
      if (mountedRef.current) {
        setVolumeExportError(errText);
      }
    } finally {
      if (mountedRef.current) {
        setVolumeDownloadingKey(null);
      }
    }
  };

  const handleMarkProjectCompleted = async () => {
    if (!selectedProjectId || markingCompleted) return;
    const reqSeq = projectSeqRef.current;
    const reqProjectId = selectedProjectId;
    patchProjectSnapshot(reqProjectId, { markingCompleted: true, exportMsg: null });
    setMarkingCompleted(true);
    setExportMsg(null);
    try {
      await projectApi.updateStatus(reqProjectId, 'completed');
      patchProjectSnapshot(reqProjectId, { markingCompleted: false, exportMsg: null });
      try {
        await useAppStore.getState().refreshProjects();
      } catch {
        // 忽略项目状态刷新异常
      }
    } catch (e) {
      const errMsg = { type: 'error' as const, text: getApiErrorMessage(e, '标记项目完成失败') };
      patchProjectSnapshot(reqProjectId, { markingCompleted: false, exportMsg: errMsg });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setExportMsg(errMsg);
      }
    } finally {
      patchProjectSnapshot(reqProjectId, { markingCompleted: false });
      if (isSameProjectContext(reqProjectId, reqSeq)) {
        setMarkingCompleted(false);
      }
    }
  };

  const totalChapters = exportReadiness?.total_chapters ?? chapters.length;
  const partialChapters = chapters.filter(isChapterPartial);
  const partialCount = exportReadiness?.partial_chapters_count ?? partialChapters.length;
  const generatedChapters = chapters.filter(isChapterGenerated);
  const generatedCount = exportReadiness?.completed_chapters ?? generatedChapters.length;
  const draftContentChapters = chapters.filter(hasChapterDraftContent);
  const progressRatio = exportReadiness?.progress_ratio || `${generatedCount}/${totalChapters}`;
  const unreadyChapters: UnreadyChapterItem[] = Array.isArray(exportReadiness?.unready_chapters)
    ? exportReadiness.unready_chapters
    : chapters
        .filter((ch) => !isChapterGenerated(ch))
        .map((ch) => {
          const st = String(ch.status || 'pending').toLowerCase();
          const hasText = hasChapterDraftContent(ch);
          const reason =
            st === 'partial'
              ? '流式中断保存的半章草稿（status=partial），正文不完整'
              : st === 'generating'
                ? '章节正在生成中（status=generating），尚未完成'
                : st === 'failed'
                  ? '章节生成失败（status=failed），请重新生成'
                  : !hasText
                    ? `空白缺章（status=${st || 'pending'}，正文为空）`
                    : `章节状态未完成（status=${st || 'pending'}）`;
          return {
            chapter_id: ch.id,
            title: ch.title,
            status: st || 'pending',
            has_content: hasText,
            word_count: ch.word_count || 0,
            reason,
          };
        });
  const pendingCount = unreadyChapters.length;
  const chaptersAllReady =
    typeof exportReadiness?.can_formal_export === 'boolean' && !exportReadiness.is_dark_bid && !exportReadiness.has_blocking_expired_certs
      ? exportReadiness.can_formal_export
      : totalChapters > 0 && unreadyChapters.length === 0;
  const canDraftExport =
    typeof exportReadiness?.can_draft_export === 'boolean'
      ? exportReadiness.can_draft_export
      : draftContentChapters.length > 0;
  const totalWords = generatedChapters.reduce((sum, ch) => sum + (ch.word_count || 0), 0);
  const completionPct = totalChapters > 0 ? Math.round((generatedCount / totalChapters) * 100) : 0;

  const currentProject = projects.find((p) => p.id === selectedProjectId) || null;
  const currentWorkflow = getProjectWorkflowState(currentProject);
  const isProjectCompleted =
    currentProject?.status === 'completed' || currentProject?.status === 'archived';
  const canMarkCompleted =
    Boolean(selectedProjectId && currentProject) &&
    currentWorkflow.getStep(3).unlocked &&
    chaptersAllReady &&
    !isProjectCompleted;

  const customTemplates = templates.filter(t => !BUILTIN_TEMPLATE_NAMES.includes(t.name));
  const defaultCompanyProfile = companyProfiles.find((p) => p.is_default) || null;
  const selectedProfile =
    companyProfiles.find((p) => p.id === selectedProfileId) || defaultCompanyProfile;
  const isDarkBidSelected =
    exportTemplate === '技术标暗标' ||
    Boolean(exportReadiness?.is_dark_bid) ||
    Boolean(exportReadiness?.dark_bid_guard?.active);
  const darkBidLiteralLeaks = Array.isArray(exportReadiness?.dark_bid_guard?.literal_leaks)
    ? exportReadiness.dark_bid_guard.literal_leaks
    : [];
  const darkBidLeakBlocked = isDarkBidSelected && darkBidLiteralLeaks.length > 0;
  const defaultWatermarkForCurrentProject = getDefaultWatermarkText(currentProject?.name);
  const needsRiskConfirm = selfcheckGate.loaded && selfcheckGate.canSubmit === false;
  const expiredCertBlocked = isExpiredCertGateBlocking(
    exportReadiness as ExportReadinessReport | null,
    allowExpiredCerts,
  );
  const baseExportBusy =
    !!exportingType ||
    coverSaving ||
    bindingSaving ||
    !selectedProjectId ||
    chaptersLoading ||
    coverLoading ||
    !chaptersLoaded ||
    Boolean(chaptersError);
  const exportDisabled =
    baseExportBusy ||
    !chaptersAllReady ||
    darkBidLeakBlocked ||
    (needsRiskConfirm && !ackRiskBeforeExport) ||
    expiredCertBlocked;
  const draftExportDisabled =
    baseExportBusy ||
    !canDraftExport ||
    darkBidLeakBlocked;

  const chapterById = useMemo(
    () => new Map(chapters.map((ch) => [ch.id, ch])),
    [chapters],
  );
  const chapterOrderMap = useMemo(
    () => new Map(chapters.map((ch, idx) => [ch.id, idx])),
    [chapters],
  );
  const unreadyChapterIdSet = useMemo(
    () => new Set(unreadyChapters.map((u) => u.chapter_id)),
    [unreadyChapters],
  );
  const assignedChapterIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const group of volumeGroups) {
      for (const chId of group.chapterIds) {
        if (chapterById.has(chId)) {
          ids.add(chId);
        }
      }
    }
    return ids;
  }, [volumeGroups, chapterById]);
  const unassignedChapters = useMemo(
    () => chapters.filter((ch) => !assignedChapterIdSet.has(ch.id)),
    [chapters, assignedChapterIdSet],
  );
  const assignedChapters = useMemo(
    () => chapters.filter((ch) => assignedChapterIdSet.has(ch.id)),
    [chapters, assignedChapterIdSet],
  );
  const nonEmptyVolumeGroups = useMemo(
    () => volumeGroups.filter((g) => g.chapterIds.some((id) => chapterById.has(id))),
    [volumeGroups, chapterById],
  );
  const emptyVolumeGroupCount = volumeGroups.length - nonEmptyVolumeGroups.length;
  const assignedUnreadyChapters = useMemo(
    () => assignedChapters.filter((ch) => !isChapterGenerated(ch) || unreadyChapterIdSet.has(ch.id)),
    [assignedChapters, unreadyChapterIdSet],
  );
  const volumeAssignedAllReady =
    assignedChapters.length > 0 &&
    assignedUnreadyChapters.length === 0 &&
    (unassignedChapters.length > 0 || chaptersAllReady);
  const volumeCanDraftExport =
    assignedChapters.some(hasChapterDraftContent) && canDraftExport;
  const volumeFormalExportDisabled =
    baseExportBusy ||
    volumeExporting ||
    nonEmptyVolumeGroups.length === 0 ||
    !volumeAssignedAllReady ||
    darkBidLeakBlocked ||
    (needsRiskConfirm && !ackRiskBeforeExport) ||
    expiredCertBlocked;
  const volumeDraftExportDisabled =
    baseExportBusy ||
    volumeExporting ||
    nonEmptyVolumeGroups.length === 0 ||
    !volumeCanDraftExport ||
    darkBidLeakBlocked;

  const effectiveTemplateRec =
    aiTemplateRecommendation ?? volumePlanContext?.template_recommendation ?? null;

  const commitVolumeConfig = useCallback(
    (
      nextGroups: EditableVolumeGroup[],
      nextOrigin: VolumePlanOrigin = nextGroups.length > 0 ? 'custom' : 'none',
      saveOptions?: { debounceMs?: number; allowClear?: boolean },
    ) => {
      setVolumeGroups(nextGroups);
      setVolumePlanOrigin(nextOrigin);
      setVolumeExportError('');
      setAiVolumePlanError('');
      if (nextOrigin === 'none') {
        setAiVolumePlanSummary('');
        setAiVolumePlanIsRefinement(false);
        setAiVolumePlanAppliedTender(false);
        setAiVolumePlanAppliedUser(false);
        setAiVolumePlanWarnings([]);
      }
      if (selectedProjectId) {
        patchProjectSnapshot(selectedProjectId, {
          volumeGroups: nextGroups,
          volumePlanOrigin: nextOrigin,
          volumeExportError: '',
          ...(nextOrigin === 'none'
            ? {
                aiVolumePlanSummary: '',
                aiVolumePlanIsRefinement: false,
                aiVolumePlanAppliedTender: false,
                aiVolumePlanAppliedUser: false,
                aiVolumePlanWarnings: [],
              }
            : {}),
        });
        persistVolumePlanToServer(selectedProjectId, nextGroups, nextOrigin, saveOptions);
      }
    },
    [selectedProjectId, patchProjectSnapshot, persistVolumePlanToServer],
  );

  const handleUndoVolumePlan = useCallback(() => {
    if (volumeGroupHistory.length === 0) return;
    const prevGroups = volumeGroupHistory[volumeGroupHistory.length - 1];
    const nextHistory = volumeGroupHistory.slice(0, -1);
    const nextOrigin: VolumePlanOrigin = prevGroups.length > 0 ? 'custom' : 'none';
    setVolumeGroupHistory(nextHistory);
    setVolumeGroups(prevGroups);
    setVolumePlanOrigin(nextOrigin);
    setAiVolumePlanError('');
    setVolumeExportError('');
    if (selectedProjectId) {
      patchProjectSnapshot(selectedProjectId, {
        volumeGroups: prevGroups,
        volumeGroupHistory: nextHistory,
        volumePlanOrigin: nextOrigin,
        volumeExportError: '',
      });
      persistVolumePlanToServer(selectedProjectId, prevGroups, nextOrigin, {
        allowClear: prevGroups.length === 0,
      });
    }
    toast.success('已回退到上一步分册方案');
  }, [volumeGroupHistory, selectedProjectId, patchProjectSnapshot, persistVolumePlanToServer]);

  const handleClearVolumePlan = useCallback(() => {
    const nextHistory =
      volumeGroups.length > 0
        ? [...volumeGroupHistory.slice(-9), volumeGroups]
        : volumeGroupHistory;
    setVolumeGroupHistory(nextHistory);
    setVolumeGroups([]);
    setVolumePlanOrigin('none');
    setVolumePlanSavedAt('');
    setAiVolumePlanError('');
    setAiVolumePlanSummary('');
    setAiVolumePlanIsRefinement(false);
    setAiVolumePlanAppliedTender(false);
    setAiVolumePlanAppliedUser(false);
    setAiVolumePlanWarnings([]);
    setVolumeExportError('');
    if (selectedProjectId) {
      patchProjectSnapshot(selectedProjectId, {
        volumeGroups: [],
        volumeGroupHistory: nextHistory,
        volumePlanOrigin: 'none',
        volumePlanSavedAt: '',
        aiVolumePlanSummary: '',
        aiVolumePlanIsRefinement: false,
        aiVolumePlanAppliedTender: false,
        aiVolumePlanAppliedUser: false,
        aiVolumePlanWarnings: [],
        volumeExportError: '',
      });
      persistVolumePlanToServer(selectedProjectId, [], 'none', { allowClear: true });
    }
  }, [volumeGroups, volumeGroupHistory, selectedProjectId, patchProjectSnapshot, persistVolumePlanToServer]);

  const handleRunAiVolumePlan = useCallback(
    async (overrides?: {
      instruction?: string;
      targetCount?: string;
      mode?: 'auto' | 'fresh' | 'refine';
    }) => {
      if (!selectedProjectId || aiVolumePlanning || volumeExporting || chapters.length === 0) {
        return;
      }
      const reqProjectId = selectedProjectId;
      const reqSeq = projectSeqRef.current;
      const planSeq = ++aiPlanSeqRef.current;

      const rawInstruction =
        overrides && 'instruction' in overrides
          ? (overrides.instruction ?? '')
          : aiVolumeInstruction;
      const rawTargetCount =
        overrides && 'targetCount' in overrides
          ? (overrides.targetCount ?? AI_VOLUME_COUNT_AUTO)
          : aiVolumeTargetCount;

      const cleanInstruction = rawInstruction.trim();
      const parsedCount =
        rawTargetCount && rawTargetCount !== AI_VOLUME_COUNT_AUTO
          ? Number.parseInt(rawTargetCount, 10)
          : undefined;
      const validTargetCount =
        typeof parsedCount === 'number' && Number.isFinite(parsedCount) && parsedCount >= 1
          ? parsedCount
          : undefined;

      if (validTargetCount !== undefined && validTargetCount > chapters.length) {
        setAiVolumePlanError(
          `当前仅有 ${chapters.length} 个顶层章节，无法拆分为 ${validTargetCount} 个非空分册，请调小目标册数或选择「AI 自动判断」。`,
        );
        return;
      }

      const validChapterIdSet = new Set(chapters.map((c) => c.id));
      const existingPayloadGroups = buildExportVolumeGroupsPayload(
        volumeGroups.map((g) => ({
          ...g,
          chapterIds: g.chapterIds.filter((id) => validChapterIdSet.has(id)),
        })),
      );
      const requestedMode = overrides?.mode || 'auto';
      const sendCurrentGroups =
        requestedMode === 'fresh'
          ? undefined
          : existingPayloadGroups;

      setAiVolumePlanning(true);
      setAiVolumePlanProgress(null);
      setAiVolumePlanError('');
      setVolumeExportError('');
      patchProjectSnapshot(reqProjectId, {
        aiVolumePlanning: true,
        aiVolumePlanProgress: null,
      });
      let handedOffToPoll = false;
      try {
        const reqTemplate = exportTemplate === 'none' ? DEFAULT_TEMPLATE_NAME : exportTemplate;
        const payload: PlanVolumesPayload = {
          template: reqTemplate,
          ...(cleanInstruction ? { user_instruction: cleanInstruction } : {}),
          ...(validTargetCount !== undefined ? { target_volume_count: validTargetCount } : {}),
          ...(sendCurrentGroups ? { current_volume_groups: sendCurrentGroups } : {}),
        };
        const res = await formatApi.planVolumes(reqProjectId, payload, { asyncMode: true });
        if (!isSameProjectContext(reqProjectId, reqSeq) || aiPlanSeqRef.current !== planSeq) {
          return;
        }
        const data = res.data;
        if (data && typeof data.task_id === 'string' && data.task_id) {
          handedOffToPoll = true;
          const initProg: ExportTaskProgressState = {
            taskId: data.task_id,
            progress: 0.12,
            message: data.already_running
              ? '正在续接后台 AI 智能分册任务...'
              : sendCurrentGroups
                ? '正在提交 AI 局部微调任务...'
                : '正在提交 AI 智能分册任务...',
            elapsedSeconds: 0,
          };
          useTaskStore.getState().notifyTaskStarted({
            task_id: data.task_id,
            task_type: 'volume_plan',
            project_id: reqProjectId,
            status: 'running',
            progress: initProg.progress,
            progress_message: initProg.message,
          });
          void pollVolumePlanTask(reqProjectId, reqSeq, data.task_id, initProg);
          return;
        }
        applyAiVolumePlanResult(reqProjectId, reqSeq, data);
      } catch (e: unknown) {
        if (!isSameProjectContext(reqProjectId, reqSeq) || aiPlanSeqRef.current !== planSeq) {
          return;
        }
        setAiVolumePlanError(
          getApiErrorMessage(e, 'AI 智能分册失败，请检查模型配置或稍后重试'),
        );
        patchProjectSnapshot(reqProjectId, {
          aiVolumePlanning: false,
          aiVolumePlanProgress: null,
        });
      } finally {
        if (!handedOffToPoll && isSameProjectContext(reqProjectId, reqSeq) && aiPlanSeqRef.current === planSeq) {
          setAiVolumePlanning(false);
          setAiVolumePlanProgress(null);
        }
      }
    },
    [
      selectedProjectId,
      aiVolumePlanning,
      volumeExporting,
      chapters,
      volumeGroups,
      aiVolumeInstruction,
      aiVolumeTargetCount,
      exportTemplate,
      isSameProjectContext,
      patchProjectSnapshot,
      pollVolumePlanTask,
      applyAiVolumePlanResult,
    ],
  );

  const handleRenameVolumeGroup = useCallback(
    (groupId: string, nextTitle: string) => {
      const nextGroups = volumeGroups.map((g) =>
        g.id === groupId ? { ...g, title: nextTitle } : g,
      );
      commitVolumeConfig(nextGroups, 'custom', { debounceMs: 500 });
    },
    [volumeGroups, commitVolumeConfig],
  );

  const handleAddVolumeGroup = useCallback(() => {
    volumeGroupSeqRef.current += 1;
    const nextGroup: EditableVolumeGroup = {
      id: `vol-custom-${Date.now()}-${volumeGroupSeqRef.current}`,
      title: `第${volumeGroups.length + 1}分册`,
      chapterIds: [],
    };
    commitVolumeConfig([...volumeGroups, nextGroup], 'custom');
  }, [volumeGroups, commitVolumeConfig]);

  const handleAddVolumeWithChapter = useCallback(
    (chapterId: string, defaultTitle: string) => {
      volumeGroupSeqRef.current += 1;
      const cleaned = volumeGroups.map((g) => ({
        ...g,
        chapterIds: g.chapterIds.filter((id) => id !== chapterId),
      }));
      const nextGroup: EditableVolumeGroup = {
        id: `vol-custom-${Date.now()}-${volumeGroupSeqRef.current}`,
        title: defaultTitle.trim() || `第${cleaned.length + 1}分册`,
        chapterIds: [chapterId],
      };
      commitVolumeConfig([...cleaned, nextGroup], 'custom');
    },
    [volumeGroups, commitVolumeConfig],
  );

  const handleDeleteVolumeGroup = useCallback(
    (groupId: string) => {
      const nextGroups = volumeGroups.filter((g) => g.id !== groupId);
      commitVolumeConfig(
        nextGroups,
        nextGroups.length > 0 ? 'custom' : 'none',
        { allowClear: nextGroups.length === 0 },
      );
    },
    [volumeGroups, commitVolumeConfig],
  );

  const handleAssignChapterToVolume = useCallback(
    (chapterId: string, targetGroupId: string) => {
      const nextGroups = volumeGroups.map((g) => {
        const without = g.chapterIds.filter((id) => id !== chapterId);
        if (targetGroupId !== VOLUME_UNASSIGNED_SELECT_VALUE && g.id === targetGroupId) {
          const merged = [...without, chapterId].sort(
            (a, b) => (chapterOrderMap.get(a) ?? 0) - (chapterOrderMap.get(b) ?? 0),
          );
          return { ...g, chapterIds: merged };
        }
        return { ...g, chapterIds: without };
      });
      commitVolumeConfig(nextGroups, 'custom');
    },
    [volumeGroups, chapterOrderMap, commitVolumeConfig],
  );

  const handleAssignAllUnassignedToLast = useCallback(() => {
    if (unassignedChapters.length === 0) return;
    const unassignedIds = unassignedChapters.map((c) => c.id);
    if (volumeGroups.length === 0) {
      volumeGroupSeqRef.current += 1;
      const nextGroup: EditableVolumeGroup = {
        id: `vol-custom-${Date.now()}-${volumeGroupSeqRef.current}`,
        title: '第1分册',
        chapterIds: unassignedIds,
      };
      commitVolumeConfig([nextGroup], 'custom');
      return;
    }
    const lastIdx = volumeGroups.length - 1;
    const nextGroups = volumeGroups.map((g, idx) => {
      if (idx !== lastIdx) return g;
      const merged = Array.from(new Set([...g.chapterIds, ...unassignedIds])).sort(
        (a, b) => (chapterOrderMap.get(a) ?? 0) - (chapterOrderMap.get(b) ?? 0),
      );
      return { ...g, chapterIds: merged };
    });
    commitVolumeConfig(nextGroups, 'custom');
  }, [unassignedChapters, volumeGroups, chapterOrderMap, commitVolumeConfig]);

  const templateOptions: TemplateCardOption[] = [
    {
      value: '通用标准标书',
      title: '通用标准标书',
      tag: '推荐',
      desc: '仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范',
    },
    {
      value: '政府采购标书',
      title: '政府采购标书',
      tag: '政采',
      desc: 'GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范',
    },
    {
      value: '部队采购标书',
      title: '部队采购标书',
      tag: '部队三册',
      desc: '军队采购规范版心+黑楷仿宋安全字体，适配价格文件、商务技术文件、资格文件三部分制式',
    },
    {
      value: '工程建设标书',
      title: '工程建设标书',
      tag: '工程',
      desc: '宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范',
    },
    {
      value: '技术标暗标',
      title: '技术标暗标',
      tag: '盲评防废标',
      desc: '全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用',
    },
    {
      value: '信息化现代标书',
      title: '信息化现代标书',
      tag: '电子标',
      desc: '全套微软雅黑+Arial+11pt正文22磅行距+10pt紧凑表，软件/算力电子标规范',
    },
    ...customTemplates.map((t) => ({
      value: t.name,
      title: t.name,
      tag: '自定义',
      desc: t.description && !t.description.startsWith('自定义模板:')
        ? t.description
        : '自定义样式模板',
    })),
    {
      value: 'none',
      title: '不排版（原始内容）',
      tag: '原样组装',
      desc: '保留原始章节结构直接合并，便于本地自由二次精调',
    },
  ];

  return (
    <PageContainer>
      <div className="-mb-4">
        <StepHeader
          step={3}
          title="标书导出"
          helpKey="export"
          subtitle="核对章节进度，套用模板导出 Word / PDF / 压缩包"
        />
      </div>

      {/* Section A: 章节完成度核对 */}
      <Card asChild className="min-w-0 max-w-full gap-3.5 px-4 md:px-5"><section aria-label="章节完成度核对">
        <SectionHeader
          icon={<BookOpen />}
          title="一、章节完成度核对"
          actions={
            <>
              {selectedProjectId && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void loadChapters(selectedProjectId)}
                  disabled={chaptersLoading}
                >
                  <RefreshCw />
                  <span>{chaptersLoading ? '刷新中...' : '刷新章节状态'}</span>
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => navigate('/generate?tab=generate')}
              >
                <PenTool />
                <span>返回投标生成</span>
              </Button>
            </>
          }
        />

        {!selectedProjectId ? (
          <Empty className="border border-dashed border-input bg-muted/50">
            <EmptyHeader>
              <EmptyMedia className="mb-1.5">
                <BookOpen className="size-7 text-muted-foreground/70" />
              </EmptyMedia>
              <EmptyTitle className="text-sm font-medium text-body">尚未选择投标项目</EmptyTitle>
              <EmptyDescription>请在顶部选择需要导出的投标项目</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : chaptersLoading ? (
          <Empty className="py-8">
            <p className="text-sm text-muted-foreground">正在加载项目章节完成情况...</p>
          </Empty>
        ) : chaptersError ? (
          <Alert variant="danger">
            <AlertTriangle />
            <AlertDescription>{chaptersError}</AlertDescription>
          </Alert>
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            {/* 单行紧凑章节进度摘要条（替代 3 张大型 KPI 卡片） */}
            <div
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/50 px-4 py-3"
            >
              <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-4 text-sm tabular-nums">
                <div className="inline-flex items-center gap-2">
                  <CheckCircle2 className={cn('size-4', chaptersAllReady ? 'text-success' : 'text-primary')} />
                  <span>
                    完整章节 <strong className="text-foreground">{progressRatio}</strong> 章
                  </span>
                  <Progress
                    value={completionPct}
                    tone={chaptersAllReady ? 'success' : 'primary'}
                    size="sm"
                    aria-label="章节生成进度"
                    className="w-20"
                  />
                  {!chaptersAllReady && totalChapters > 0 && (
                    <Badge variant="warning" size="sm">
                      {pendingCount} 章未就绪
                    </Badge>
                  )}
                </div>
                <span className="text-muted-foreground">
                  累计正文 <strong className="text-foreground">{totalWords.toLocaleString()}</strong> 字
                </span>
              </div>
              {(generatedCount > 0 || canDraftExport) && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowChapterDetails((prev) => !prev)}
                    aria-expanded={showChapterDetails}
                  >
                    {showChapterDetails ? <ChevronDown /> : <ChevronRight />}
                    <span>{showChapterDetails ? '收起章节明细' : `展开章节明细（${totalChapters} 章）`}</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => {
                      document.getElementById('export-delivery-section')?.scrollIntoView({ behavior: 'smooth' });
                    }}
                  >
                    <Download />
                    <span>去导出</span>
                  </Button>
                </div>
              )}
            </div>

            {!canDraftExport ? (
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>
                  {totalChapters === 0 ? '当前项目尚未创建目录或章节' : '当前项目尚未生成任何章节正文'}
                </AlertTitle>
                <AlertDescription className="text-xs">
                  请先前往「投标生成」生成至少 1 个章节正文后再导出。
                </AlertDescription>
                <AlertAction>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => navigate('/generate?tab=generate')}
                  >
                    <span>前往投标生成</span>
                    <ArrowRight />
                  </Button>
                </AlertAction>
              </Alert>
            ) : (
              <>
                {unreadyChapters.length > 0 && (
                  <Alert variant="warning" layout="stacked" className="py-2.5">
                    <AlertHeader>
                      <AlertTitle className="text-xs">
                        <AlertTriangle className="size-3.5" />
                        <span>
                          章节完整度 {progressRatio}（尚有 {unreadyChapters.length} 章未就绪）：正式导出已拦截，请补全全部章节或使用下方「草稿导出」
                        </span>
                      </AlertTitle>
                    </AlertHeader>
                    <div className="flex flex-col gap-1.5 text-xs">
                      {unreadyChapters.slice(0, 6).map((item) => (
                        <div
                          key={item.chapter_id || item.title}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <Badge variant={item.status === 'partial' ? 'warning' : 'neutral'} size="sm">
                              {item.status === 'partial' ? '半章草稿' : item.status === 'failed' ? '生成失败' : '未完成'}
                            </Badge>
                            <strong>{item.title}</strong>
                            <span className="text-muted-foreground">· {item.reason}</span>
                          </div>
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => handleJumpToUnreadyChapter(item)}
                            className="h-6 shrink-0 px-2 py-0 text-2xs"
                          >
                            <PenTool className="size-3" />
                            <span>前往补全</span>
                          </Button>
                        </div>
                      ))}
                      {unreadyChapters.length > 6 && (
                        <div className="text-muted-foreground">另有 {unreadyChapters.length - 6} 章未就绪</div>
                      )}
                    </div>
                  </Alert>
                )}

                {showChapterDetails && (
                <Table stackOnMobile containerClassName="max-h-70 max-w-full overflow-y-auto overflow-x-auto">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-17">序号</TableHead>
                      <TableHead>章节标题</TableHead>
                      <TableHead className="w-30 text-right">正文字数</TableHead>
                      <TableHead className="w-28 text-right">完成状态</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {chapters.map((ch, idx) => {
                      const done = isChapterGenerated(ch);
                      const partial = isChapterPartial(ch);
                      return (
                        <TableRow key={ch.id}>
                          <TableCell className="font-semibold text-muted-foreground tabular-nums">
                            {String(idx + 1).padStart(2, '0')}
                          </TableCell>
                          <TableCell className={cn(done || partial ? 'font-medium text-foreground' : 'font-normal text-muted-foreground')}>
                            {ch.title}
                          </TableCell>
                          <TableCell className={cn('text-right tabular-nums', done || partial ? 'text-body' : 'text-muted-foreground')}>
                            {done || (partial && (ch.word_count || 0) > 0) ? `${(ch.word_count || 0).toLocaleString()} 字` : '-'}
                          </TableCell>
                          <TableCell className="text-right">
                            {done ? (
                              <Badge variant="success">
                                <CheckCircle2 />
                                已生成
                              </Badge>
                            ) : partial ? (
                              <Badge variant="warning">
                                <AlertTriangle />
                                草稿（未完成）
                              </Badge>
                            ) : (
                              <Badge variant="neutral">
                                <Clock />
                                待生成
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
                )}
              </>
            )}
          </div>
        )}
      </section></Card>

      {/* Section A1.5: 企业档案绑定与证照防盗用水印（暗标模式下收起为一行说明） */}
      {selectedProjectId && (
        <Card asChild className="gap-3 px-4 md:px-5"><section aria-label="企业档案绑定与证照防盗用水印">
          <SectionHeader
            icon={<Building2 />}
            title="二、企业档案与防盗用水印"
            actions={
              exportTemplate !== '技术标暗标' && (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => void loadCompanyBinding(selectedProjectId, projectSeqRef.current)}
                    disabled={profilesLoading}
                  >
                    <RefreshCw />
                    <span>{profilesLoading ? '刷新中...' : '刷新档案'}</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                  >
                    <Building2 />
                    <span>{canWriteCompany ? '维护企业档案' : '查看企业档案'}</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                  >
                    <Upload />
                    <span>{canWriteCompany ? '去上传证照' : '查看资质证照库'}</span>
                  </Button>
                </>
              )
            }
            meta={
              exportTemplate === '技术标暗标' ? (
                <span className="text-xs text-muted-foreground">暗标模式不使用企业档案与水印</span>
              ) : bindingDirty ? (
                <Badge variant="warning">水印文案未保存</Badge>
              ) : undefined
            }
          />

          {exportTemplate !== '技术标暗标' && (
            <div className="flex flex-col gap-3">
              {/* 企业档案选择 + 一键回填封面 */}
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/50 px-3.5 py-3"
              >
                <div
                  className="flex min-w-0 flex-[1_1_100%] flex-wrap items-center gap-2.5 md:flex-[1_1_320px]"
                >
                  <Label
                    className="text-xs font-semibold whitespace-nowrap text-foreground"
                    htmlFor="export-company-profile-select"
                  >
                    企业档案
                  </Label>
                  {companyProfiles.length > 0 ? (
                    <Select
                      value={toSelectValue(selectedProfileId)}
                      disabled={profilesLoading || bindingSaving}
                      onValueChange={(value) => void handleSelectCompanyProfile(fromSelectValue(value))}
                    >
                      <SelectTrigger
                        id="export-company-profile-select"
                        size="sm"
                        className="max-w-full flex-[1_1_100%] md:min-w-60 md:max-w-95 md:flex-[1_1_240px]"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SELECT_EMPTY_VALUE}>
                          {defaultCompanyProfile
                            ? `跟随默认企业档案（${defaultCompanyProfile.name}）`
                            : '未指定企业档案'}
                        </SelectItem>
                        {companyProfiles.map((prof) => {
                          const metaParts: string[] = [];
                          if (prof.is_default) metaParts.push('默认');
                          if (typeof prof.asset_count === 'number') metaParts.push(`${prof.asset_count}份证照`);
                          if (prof.expired_asset_count && prof.expired_asset_count > 0) {
                            metaParts.push(`${prof.expired_asset_count}份过期`);
                          }
                          const suffix = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
                          return (
                            <SelectItem key={prof.id} value={prof.id}>
                              {prof.name}{suffix}
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>
                        {canWriteCompany
                          ? '尚未创建企业档案，创建后可自动填充企业信息与证照原件。'
                          : '当前尚未配置企业档案，请联系管理员在「知识库」中完成配置。'}
                      </span>
                      {canWriteCompany && (
                        <Button
                          variant="primary"
                          size="sm"
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                        >
                          <span>前往创建企业档案</span>
                          <ArrowRight />
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {selectedProfile && (
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Tooltip
                      title="一键回填并保存投标封面"
                      content={`将「${selectedProfile.name}」的投标人名称、法定代表人、授权代表自动写入封面配置并保存`}
                    >
                      <Button
                        variant="primary"
                        size="sm"
                        type="button"
                        onClick={() => void handleApplyProfileToCover('binding')}
                        disabled={coverSaving || coverLoading}
                      >
                        <Sparkles />
                        <span>{coverSaving ? '回填中...' : '一键回填封面'}</span>
                      </Button>
                    </Tooltip>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                    >
                      <span>查看资质证照库</span>
                    </Button>
                  </div>
                )}
              </div>

              {/* 证照原件动态防盗用水印配置 */}
              <div
                className="flex flex-col gap-2.5 rounded-lg border bg-muted/50 px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex items-center gap-2">
                    <Checkbox
                      id="export-watermark-toggle"
                      checked={enableWatermark}
                      disabled={bindingSaving}
                      onCheckedChange={(checked) => void handleToggleWatermark(checked === true)}
                    />
                    <Label
                      htmlFor="export-watermark-toggle"
                      className="cursor-pointer gap-2 font-semibold text-foreground"
                    >
                      <Stamp className="size-3.5 text-primary" />
                      <span>证照原件动态防盗用水印</span>
                    </Label>
                  </div>
                  <InfoTip
                    title="证照防盗用水印"
                    content="仅在导出时给临时副本中的证照扫描件叠加半透明斜向水印，不修改资质证照库里的原图。"
                  />
                </div>

                {enableWatermark && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      size="sm"
                      type="text"
                      aria-label="证照动态水印文案"
                      value={watermarkText}
                      onChange={(e) => {
                        setWatermarkText(e.target.value);
                        setBindingDirty(true);
                      }}
                      placeholder={defaultWatermarkForCurrentProject}
                      className="min-w-0 flex-[1_1_100%] md:flex-[1_1_300px]"
                    />
                    {watermarkText.trim() !== defaultWatermarkForCurrentProject && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={bindingSaving}
                        onClick={() => {
                          setWatermarkText(defaultWatermarkForCurrentProject);
                          void handleSaveWatermarkText(defaultWatermarkForCurrentProject);
                        }}
                      >
                        恢复默认文案
                      </Button>
                    )}
                    <Button
                      variant={bindingDirty ? 'primary' : 'secondary'}
                      size="sm"
                      type="button"
                      disabled={bindingSaving || !bindingDirty}
                      onClick={() => void handleSaveWatermarkText()}
                    >
                      <Save />
                      <span>{bindingSaving ? '保存中...' : '保存水印文案'}</span>
                    </Button>
                  </div>
                )}
              </div>

              {bindingMsg && (
                <Alert variant={bindingMsg.type === 'success' ? 'success' : 'danger'} className="px-3 py-2">
                  {bindingMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
                  <AlertDescription>{bindingMsg.text}</AlertDescription>
                </Alert>
              )}
            </div>
          )}
        </section></Card>
      )}

      {/* Section A2: 投标封面信息配置（默认折叠为单行摘要，暗标模式自动隐藏表单） */}
      {selectedProjectId && (
        <Card asChild className="gap-3 px-4 md:px-5"><section aria-label="投标封面信息配置">
          <SectionHeader
            icon={<Stamp />}
            title="三、投标封面信息配置"
            actions={
              exportTemplate !== '技术标暗标' && (
                <>
                  {showCoverForm && selectedProfile && (
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={() => void handleApplyProfileToCover('cover')}
                      disabled={coverSaving || coverLoading}
                    >
                      <Sparkles />
                      <span>从企业档案填充</span>
                    </Button>
                  )}
                  {showCoverForm && (
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      onClick={() => void handleSaveCover()}
                      disabled={coverSaving || coverLoading}
                    >
                      <Save />
                      <span>{coverSaving ? '保存中...' : '保存封面配置'}</span>
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowCoverForm((prev) => !prev)}
                    aria-expanded={showCoverForm}
                  >
                    {showCoverForm ? <ChevronDown /> : <ChevronRight />}
                    <span>{showCoverForm ? '收起封面表单' : '展开填写 / 修改封面'}</span>
                  </Button>
                </>
              )
            }
            meta={
              <>
                {exportTemplate === '技术标暗标' ? (
                  <span className="text-xs text-muted-foreground">暗标模式不使用封面</span>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    投标人：{coverConfig.bidder_name || '未填写'} · 版本：{coverConfig.copy_type || '正本'}
                    {coverConfig.project_code ? ` · 编号：${coverConfig.project_code}` : ''}
                  </span>
                )}
                {coverDirty && exportTemplate !== '技术标暗标' && (
                  <Badge variant="warning">未保存</Badge>
                )}
              </>
            }
          />

          {exportTemplate !== '技术标暗标' && showCoverForm ? (
          <div
            className="grid grid-cols-1 gap-x-4 gap-y-3 md:grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))]"
          >
            <Field>
              <FieldLabel htmlFor="export-cover-bidder-name">投标人名称（盖单位章）</FieldLabel>
              <Input
                id="export-cover-bidder-name"
                size="sm"
                type="text"
                value={coverConfig.bidder_name || ''}
                onChange={(e) => updateCoverField('bidder_name', e.target.value)}
                placeholder="如：某某信息技术有限公司"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-cover-legal-rep">法定代表人</FieldLabel>
              <Input
                id="export-cover-legal-rep"
                size="sm"
                type="text"
                value={coverConfig.legal_rep || ''}
                onChange={(e) => updateCoverField('legal_rep', e.target.value)}
                placeholder="如：张三"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-cover-authorized-rep">授权代表（可选）</FieldLabel>
              <Input
                id="export-cover-authorized-rep"
                size="sm"
                type="text"
                value={coverConfig.authorized_rep || ''}
                onChange={(e) => updateCoverField('authorized_rep', e.target.value)}
                placeholder="委托代理人姓名"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-cover-project-code">项目编号</FieldLabel>
              <Input
                id="export-cover-project-code"
                size="sm"
                type="text"
                value={coverConfig.project_code || ''}
                onChange={(e) => updateCoverField('project_code', e.target.value)}
                placeholder="自动回填招标解读或手动填写"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-cover-lot-no">标段 / 包号</FieldLabel>
              <Input
                id="export-cover-lot-no"
                size="sm"
                type="text"
                value={coverConfig.lot_no || ''}
                onChange={(e) => updateCoverField('lot_no', e.target.value)}
                placeholder="如：第 01 包 / 一标段"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="export-cover-bid-date">投标日期</FieldLabel>
              <Input
                id="export-cover-bid-date"
                size="sm"
                type="text"
                value={coverConfig.bid_date || ''}
                onChange={(e) => updateCoverField('bid_date', e.target.value)}
                placeholder="如：2026年11月29日"
              />
            </Field>
            <Field>
              <FieldTitle id="export-cover-copy-type-label">标书版本</FieldTitle>
              <ToggleGroup
                type="single"
                variant="segmented"
                rovingFocus={false}
                aria-labelledby="export-cover-copy-type-label"
                value={coverConfig.copy_type || '正本'}
                // 再次点击已选中项时 Radix 给出空值，仍按当前项处理（与原来一样会标记封面未保存）
                onValueChange={(next) => updateCoverField('copy_type', next || coverConfig.copy_type || '正本')}
                className="w-full"
              >
                {(['正本', '副本'] as const).map((ct) => (
                  <Tooltip
                    key={ct}
                    wrapperClassName="flex-1"
                    title={ct}
                    content={
                      ct === '正本'
                        ? '封面右上角标注「正本」，用于加盖鲜章'
                        : '封面右上角标注「副本」，用于分发审阅'
                    }
                  >
                    <ToggleGroupItem value={ct} className="w-full text-xs">
                      {ct}
                    </ToggleGroupItem>
                  </Tooltip>
                ))}
              </ToggleGroup>
            </Field>
          </div>
          ) : null}

          {coverMsg && (
            <Alert variant={coverMsg.type === 'success' ? 'success' : 'danger'}>
              {coverMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
              <AlertDescription>{coverMsg.text}</AlertDescription>
            </Alert>
          )}
        </section></Card>
      )}

      {/* Section B: 样式模板选择与导出操作 */}
      <Card asChild className="min-w-0 max-w-full gap-3.5 px-4 md:px-5">
      <section
        id="export-delivery-section"
        aria-label="样式模板选择与导出操作"
      >
        <div className="flex flex-col gap-2">
        <SectionHeader
          icon={<Download />}
          title="四、选择样式模板与导出"
          actions={
          <>
            {isProjectCompleted && (
              <Badge variant="success">
                <CheckCircle2 />
                <span>项目已完成</span>
              </Badge>
            )}
            {canMarkCompleted && (
              <Tooltip
                title="标记项目已完成"
                content="将项目在工作台归入「已完成」状态"
              >
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => void handleMarkProjectCompleted()}
                  disabled={markingCompleted}
                >
                  <CheckCircle2 />
                  <span>{markingCompleted ? '标记中...' : '标记为已完成'}</span>
                </Button>
              </Tooltip>
            )}
            {selectedProjectId && generatedCount > 0 && (
              <Tooltip
                title="一键版式合规预检"
                content="检查封面、页边距、字号与暗标脱敏是否合规"
              >
                <Button
                  variant="soft"
                  size="sm"
                  type="button"
                  onClick={() => void handleProjectFormatCheck()}
                  disabled={formatChecking}
                >
                  <FileCheck2 />
                  <span>{formatChecking ? '版式预检中...' : '一键版式合规预检'}</span>
                </Button>
              </Tooltip>
            )}
          </>
          }
        />

        {/* 样式模板紧凑摘要条（默认收起多卡片网格，让首屏直接呈现导出按钮） */}
        {(() => {
          const activeOpt =
            templateOptions.find((o) => o.value === exportTemplate) || templateOptions[0];
          return (
            <div>
              <div
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border bg-muted/50 px-3.5 py-2.5"
              >
                <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-2">
                  <span className="text-xs text-muted-foreground">当前样式模板：</span>
                  <strong className="text-sm text-primary">
                    {activeOpt?.title || exportTemplate}
                  </strong>
                  {activeOpt?.tag && (
                    <Badge variant="primary" size="sm">
                      {activeOpt.tag}
                    </Badge>
                  )}
                  {activeOpt?.desc && (
                    <span className="text-xs text-muted-foreground">
                      {activeOpt.desc}
                    </span>
                  )}
                </div>
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 md:shrink-0">
                  <Tooltip content="刷新样式模板列表">
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => void loadTemplates()}
                      disabled={templatesLoading}
                      className="px-2 py-0"
                    >
                      <RefreshCw />
                      <span>{templatesLoading ? '刷新中...' : '刷新模板'}</span>
                    </Button>
                  </Tooltip>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => handleOpenTemplateSettings()}
                    className="border-primary-border text-primary hover:not-disabled:border-primary-border hover:not-disabled:text-primary"
                  >
                    <Settings />
                    <span>
                      {canManageTemplates
                        ? '管理 / 修改样式模板'
                        : '查看样式参数'}
                    </span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => setShowTemplateGrid((prev) => !prev)}
                    aria-expanded={showTemplateGrid}
                  >
                    {showTemplateGrid ? <ChevronDown /> : <ChevronRight />}
                    <span>
                      {showTemplateGrid ? '收起模板列表' : `更换样式模板（${templateOptions.length} 款）`}
                    </span>
                  </Button>
                </div>
              </div>

              {/* 依据标书要求推荐样式模板（招标解读即时推荐 + AI 分册同步复核） */}
              {effectiveTemplateRec?.recommended_template &&
                (volumePlanContext?.has_analysis || effectiveTemplateRec.source !== 'default') && (
                  <div className="mt-2.5 flex flex-col gap-1.5 rounded-md border border-teal-border/80 bg-teal-soft/35 px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Sparkles className="size-3.5 shrink-0 text-teal" />
                        <span className="text-xs text-muted-foreground">标书建议样式模板：</span>
                        <strong className="text-xs font-semibold text-foreground">
                          {effectiveTemplateRec.recommended_template}
                        </strong>
                        <Badge variant="teal" size="sm">
                          {effectiveTemplateRec.source === 'ai' ? 'AI 结合标书推荐' : '依据招标要求推荐'}
                        </Badge>
                        {(effectiveTemplateRec.matched_signals || []).slice(0, 3).map((sig, sIdx) => (
                          <Badge key={`${sig}-${sIdx}`} variant="neutral" size="sm">
                            {sig}
                          </Badge>
                        ))}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {exportTemplate === effectiveTemplateRec.recommended_template ? (
                          <Badge variant="success" size="sm">
                            <CheckCircle2 className="size-3" />
                            <span>已采用建议模板</span>
                          </Badge>
                        ) : (
                          <Button
                            variant="soft"
                            size="sm"
                            type="button"
                            onClick={() => {
                              void handleSelectExportTemplate(effectiveTemplateRec.recommended_template);
                              toast.success(`已切换为建议样式模板「${effectiveTemplateRec.recommended_template}」`);
                            }}
                          >
                            <Sparkles />
                            <span>采纳建议模板</span>
                          </Button>
                        )}
                      </div>
                    </div>
                    {effectiveTemplateRec.reason && (
                      <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                        {effectiveTemplateRec.reason}
                      </p>
                    )}
                    {Array.isArray(effectiveTemplateRec.explicit_format_notes) &&
                      effectiveTemplateRec.explicit_format_notes.length > 0 && (
                        <div className="flex flex-col gap-0.5 rounded-sm border border-border/70 bg-card/80 px-2.5 py-1.5 text-2xs leading-relaxed text-body">
                          <span className="font-semibold text-foreground">招标原文版式/装订线索（可点上方「管理 / 修改样式模板」核对微调）：</span>
                          {effectiveTemplateRec.explicit_format_notes.map((note, nIdx) => (
                            <span key={`fmt-note-${nIdx}`}>· {note}</span>
                          ))}
                        </div>
                      )}
                  </div>
                )}

              {templateSaveError && (
                <Alert variant="danger" className="mt-2.5 px-3 py-2">
                  <AlertTriangle />
                  <AlertDescription>{templateSaveError}</AlertDescription>
                </Alert>
              )}

              {showTemplateGrid && (
                <>
                <div
                  className="mt-2.5 grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,250px),1fr))]"
                  role="radiogroup"
                  aria-label="样式模板"
                >
                  {templateOptions.map((opt) => {
                    const isSelected = exportTemplate === opt.value;
                    const isRecommended =
                      Boolean(effectiveTemplateRec?.recommended_template) &&
                      (volumePlanContext?.has_analysis || effectiveTemplateRec?.source !== 'default') &&
                      effectiveTemplateRec?.recommended_template === opt.value;
                    return (
                      <Button
                        key={opt.value}
                        variant="secondary"
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => {
                          void handleSelectExportTemplate(opt.value);
                          setShowTemplateGrid(false);
                        }}
                        className={cn(
                          'h-full w-full flex-col items-stretch justify-start gap-1.5 rounded-lg px-3.5 py-3 text-left font-normal whitespace-normal text-body transition-all',
                          isSelected
                            ? 'border-[1.5px] border-primary bg-primary-soft/50 ring-[3px] ring-primary/10 hover:not-disabled:border-primary hover:not-disabled:bg-primary-soft/50'
                            : 'border-border',
                        )}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn('size-3.75 shrink-0 rounded-full bg-card transition-all', isSelected ? 'border-[4.5px] border-primary' : 'border-[1.5px] border-input')}
                              aria-hidden="true"
                            />
                            <span
                              className={cn('truncate text-sm font-semibold', isSelected ? 'text-primary' : 'text-foreground')}
                            >
                              {opt.title}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {isRecommended && (
                              <Badge variant="teal" size="sm">标书建议</Badge>
                            )}
                            <Badge variant={isSelected ? 'primary' : 'neutral'} size="sm">
                              {opt.tag}
                            </Badge>
                          </div>
                        </div>
                        <div className="pl-6 text-xs leading-normal text-muted-foreground">
                          {opt.desc}
                        </div>
                      </Button>
                    );
                  })}
                </div>
                </>
              )}
            </div>
          );
        })()}
        </div>

        {/* 版式合规预检进度与结果（紧跟预检按钮下方、导出按钮上方展示，避免落在页底被忽略） */}
        {formatChecking && (() => {
          const pct = Math.min(100, Math.max(8, Math.round((formatCheckProgress?.progress ?? 0.2) * 100)));
          return (
            <div
              className="flex flex-col gap-2 rounded-lg border border-primary-border bg-primary-soft/50 px-4 py-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2 text-sm font-semibold text-primary-strong">
                  <Spinner className="size-4" aria-hidden="true" />
                  <span>{formatCheckProgress?.message || '正在执行一键版式合规预检...'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="primary" className="tabular-nums">
                    {pct}%
                  </Badge>
                  {typeof formatCheckProgress?.elapsedSeconds === 'number' && formatCheckProgress.elapsedSeconds > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      已耗时 {formatCheckProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {formatCheckProgress?.taskId && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelExportPageTask(formatCheckProgress.taskId, 'format_check')}
                      className="h-6 px-2 py-0"
                    >
                      <X />
                      <span>取消预检</span>
                    </Button>
                  )}
                </div>
              </div>
              <Progress value={pct} tone="primary" aria-label="版式合规预检进度" />
            </div>
          );
        })()}

        {formatCheckError && (
          <Alert variant="danger">
            <AlertTriangle />
            <AlertDescription>{formatCheckError}</AlertDescription>
          </Alert>
        )}

        {formatCheckResult && (
          <div
            className="flex flex-col gap-3 rounded-lg border bg-muted/50 px-4 py-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2 text-sm font-semibold">
                <FileCheck2 className="size-4 text-primary" />
                <span>版式合规预检结果（模板：{formatCheckResult.template}）</span>
              </div>
              <div className="inline-flex items-center gap-2">
                <Badge variant={formatCheckResult.compliance_rate >= 95 ? 'success' : 'warning'}>
                  合规率 {formatCheckResult.compliance_rate}% · 问题 {formatCheckResult.total_issues} 处
                </Badge>
                <Tooltip content="收起预检结果">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    type="button"
                    onClick={() => setFormatCheckResult(null)}
                    aria-label="收起预检结果"
                  >
                    <X />
                  </Button>
                </Tooltip>
              </div>
            </div>
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              <span>字体偏差：<strong>{formatCheckResult.font_issues}</strong></span>
              <span>字号偏差：<strong>{formatCheckResult.size_issues}</strong></span>
              <span>缩进缺失：<strong>{formatCheckResult.indent_issues}</strong></span>
              <span>边距偏差：<strong>{formatCheckResult.margin_issues}</strong></span>
            </div>
            {formatCheckResult.issues.length > 0 && (
              <Table stackOnMobile containerClassName="max-h-55 max-w-full overflow-y-auto overflow-x-auto">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-22.5">类型</TableHead>
                    <TableHead className="w-30">期望值</TableHead>
                    <TableHead className="w-30">实际值</TableHead>
                    <TableHead>位置预览</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {formatCheckResult.issues.slice(0, 30).map((iss, idx) => {
                    const issueTypeMap: Record<string, string> = {
                      font: '字体偏差',
                      font_name: '字体偏差',
                      font_size: '字号偏差',
                      size: '字号偏差',
                      indent: '首行缩进',
                      first_line_indent: '首行缩进',
                      line_spacing: '行距偏差',
                      spacing: '段间距偏差',
                      margin: '页边距偏差',
                      page_margin: '页边距偏差',
                      heading: '标题样式',
                      table: '表格格式',
                      header_footer: '页眉页脚',
                      page_number: '页码格式',
                    };
                    const typeLabel = issueTypeMap[String(iss.type || '').toLowerCase()] || iss.type;
                    return (
                      <TableRow key={idx}>
                        <TableCell><Badge variant="warning">{typeLabel}</Badge></TableCell>
                        <TableCell>{iss.expected}</TableCell>
                        <TableCell className="text-destructive">{iss.actual}</TableCell>
                        <TableCell>{iss.text_preview || iss.detail || '-'}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
            {(() => {
              // 表格最多列出 30 条，其余明确告知未列出，避免误以为问题只有这些
              const listed = Math.min(30, formatCheckResult.issues.length);
              const hiddenCount =
                Math.max(formatCheckResult.total_issues, formatCheckResult.issues.length) - listed;
              return listed > 0 && hiddenCount > 0 ? (
                <div className="text-xs text-muted-foreground">
                  另有 {hiddenCount} 处未列出
                </div>
              ) : null;
            })()}
          </div>
        )}

        {/* 导出前企业资料、证照有效期与暗标合规核验卡 */}
        {selectedProjectId && (totalChapters > 0 || canDraftExport) && (() => {
          const r = exportReadiness;
          const darkBidGuard = r?.dark_bid_guard;
          const literalLeaks = Array.isArray(darkBidGuard?.literal_leaks) ? darkBidGuard.literal_leaks : [];
          const missingFields = Array.isArray(r?.missing_profile_fields) ? r.missing_profile_fields : [];
          const missingCerts = Array.isArray(r?.missing_certificates) ? r.missing_certificates : [];
          const expiredCerts = Array.isArray(r?.expired_certificates) ? r.expired_certificates : [];
          const expiringSoonCerts = Array.isArray(r?.expiring_soon_certificates)
            ? r.expiring_soon_certificates
            : [];
          const refPlaceholders = Array.isArray(r?.referenced_placeholders) ? r.referenced_placeholders : [];
          const refCertSlots = Array.isArray(r?.referenced_cert_slots) ? r.referenced_cert_slots : [];
          const pendingManualItems = Array.isArray(r?.pending_manual_items) ? r.pending_manual_items : [];
          const pendingManualCount =
            typeof r?.pending_manual_count === 'number'
              ? r.pending_manual_count
              : pendingManualItems.length;
          const hasBlockingExpired = Boolean(r && !r.is_dark_bid && r.has_blocking_expired_certs);

          const pendingManualGroups: Array<{
            key: string;
            chapterTitle: string;
            items: PendingManualItem[];
          }> = [];
          const pendingGroupIndexMap = new Map<string, number>();
          for (const item of pendingManualItems) {
            const groupKey = item.chapter_id || item.chapter_title || '未命名章节';
            const existingIdx = pendingGroupIndexMap.get(groupKey);
            if (existingIdx !== undefined) {
              pendingManualGroups[existingIdx].items.push(item);
            } else {
              pendingGroupIndexMap.set(groupKey, pendingManualGroups.length);
              pendingManualGroups.push({
                key: groupKey,
                chapterTitle: item.chapter_title || '未命名章节',
                items: [item],
              });
            }
          }

          // 暗标模式下的防护说明只在下方说明条里讲一次，状态徽标仅在有泄密风险时出现；
          // 未绑定企业档案时不能显示"已就绪"
          const statusBadge: { tone: Tone; text: string } | null = readinessLoading
            ? { tone: 'primary', text: '正在核验...' }
            : isDarkBidSelected
              ? literalLeaks.length > 0
                ? { tone: 'danger', text: `检测到 ${literalLeaks.length} 处暗标泄密风险` }
                : pendingManualCount > 0
                  ? { tone: 'warning', text: `${pendingManualCount} 处正文待人工补充` }
                  : null
              : hasBlockingExpired
                ? { tone: 'danger', text: '证照已过期 · 正式导出已拦截' }
                : missingFields.length > 0 || missingCerts.length > 0 || expiredCerts.length > 0
                  ? { tone: 'warning', text: '存在待补资料或证照提醒' }
                  : pendingManualCount > 0
                    ? { tone: 'warning', text: `${pendingManualCount} 处正文待人工补充` }
                    : expiringSoonCerts.length > 0
                      ? { tone: 'warning', text: `${expiringSoonCerts.length} 份证照即将到期` }
                      : r
                        ? r.profile_id
                          ? { tone: 'success', text: '企业资料与证照已就绪' }
                          : { tone: 'neutral', text: '未绑定企业档案' }
                        : { tone: 'neutral', text: '待核验' };

          return (
            <div
              className={cn(
                'flex flex-col gap-2.5 rounded-lg px-4 py-3.5',
                hasBlockingExpired || (isDarkBidSelected && literalLeaks.length > 0)
                  ? 'border border-destructive-border bg-destructive-soft/40'
                  : missingFields.length > 0 || missingCerts.length > 0 || pendingManualCount > 0 || isDarkBidSelected
                    ? 'border border-warning-border bg-muted/50'
                    : 'border bg-muted/50',
              )}
              aria-label="导出前企业资料与证照核验"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {hasBlockingExpired || (isDarkBidSelected && literalLeaks.length > 0) ? (
                    <ShieldAlert className="size-4 text-destructive" />
                  ) : isDarkBidSelected ? (
                    <EyeOff className="size-4 text-warning" />
                  ) : (
                    <ShieldCheck className={cn('size-4', r?.can_export_cleanly ? 'text-success' : 'text-primary')} />
                  )}
                  <span className="text-sm font-semibold text-foreground">
                    导出前企业资料与证照核验
                  </span>
                  {statusBadge && <Badge variant={statusBadge.tone}>{statusBadge.text}</Badge>}
                  {r?.export_version && (
                    <Badge variant="neutral" size="sm" title="当前预检与导出绑定的内容版本摘要">
                      版本 {r.export_version}
                    </Badge>
                  )}
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={readinessLoading}
                  onClick={() => void loadExportReadiness(selectedProjectId, exportTemplate, selectedProfileId)}
                  className="h-6.5 px-2.5 py-0 text-xs"
                >
                  {readinessLoading ? <Spinner aria-hidden="true" className="size-3" /> : <RefreshCw />}
                  <span>{readinessLoading ? '核验中...' : '重新核验'}</span>
                </Button>
              </div>

              {readinessError && (
                <Alert variant="danger" className="px-3 py-2">
                  <AlertTriangle />
                  <AlertDescription>{readinessError}</AlertDescription>
                </Alert>
              )}

              {/* 暗标防护与泄密扫描 */}
              {isDarkBidSelected && (
                <div className="flex flex-col gap-2">
                  <Alert variant="warning" className="px-3 py-2.5">
                    <EyeOff />
                    <AlertDescription className="text-xs leading-normal">
                      <strong>暗标模式：</strong>
                      导出时自动省略封面、页眉页脚、页码与文档作者，不填充企业信息、不嵌入证照，也不加水印。
                      {darkBidGuard && (darkBidGuard.blocked_placeholder_count > 0 || darkBidGuard.blocked_cert_count > 0) && (
                        <span>
                          {' '}本次正文共检测到 <strong>{darkBidGuard.blocked_placeholder_count}</strong> 处企业信息填充项、
                          <strong>{darkBidGuard.blocked_cert_count}</strong> 处证照贴图位，导出时将自动脱敏/剥离。
                        </span>
                      )}
                    </AlertDescription>
                  </Alert>

                  {literalLeaks.length > 0 && (
                    <Alert variant="danger" layout="stacked" className="px-3 py-2.5">
                      <AlertHeader>
                        <AlertTitle>
                          <ShieldAlert className="size-4" />
                          <span>暗标泄密已拦截：正文中检测到企业敏感身份信息，正式导出已被后端门禁阻断！</span>
                        </AlertTitle>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => navigate('/generate?tab=generate')}
                        >
                          <PenTool />
                          <span>前往投标生成脱敏修改</span>
                        </Button>
                      </AlertHeader>
                      <div className="flex flex-col gap-1.5 text-xs">
                        {literalLeaks.slice(0, 8).map((leak, idx) => (
                          <div
                            key={`${leak.chapter_id || leak.chapter_title}-${leak.field_label}-${idx}`}
                            className="flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="min-w-0 flex-1">
                              · 章节「<strong>{leak.chapter_title}</strong>」
                              {leak.location ? `（${leak.location}）` : ''}命中 <strong>{leak.field_label}</strong>
                              {leak.matched_text ? `「${leak.matched_text}」` : ''}（出现 {leak.hit_count} 次）
                            </div>
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              onClick={() => handleJumpToDarkBidLeak(leak)}
                              className="h-6 shrink-0 px-2 py-0 text-2xs"
                            >
                              <MapPin className="size-3" />
                              <span>定位脱敏</span>
                            </Button>
                          </div>
                        ))}
                        {literalLeaks.length > 8 && (
                          <div className="text-muted-foreground">
                            另有 {literalLeaks.length - 8} 处明文泄密，请前往章节正文全面排查后重新核验。
                          </div>
                        )}
                      </div>
                    </Alert>
                  )}
                </div>
              )}

              {/* 非暗标模式：过期证照阻断门禁 + 临期提醒 + 缺失字段 + 缺失证照 */}
              {r && !isDarkBidSelected && (
                <>
                  {/* 1. 已过期证照（带强制拦截与显式草稿放行开关） */}
                  {expiredCerts.length > 0 && (
                    <Alert variant="danger" layout="stacked" className="gap-2.5 px-3 py-2.5">
                      <AlertHeader>
                        <AlertTitle>
                          <ShieldAlert className="size-4" />
                          <span>
                            {hasBlockingExpired
                              ? `导出已拦截：标书正文引用了 ${expiredCerts.filter((c) => c.referenced).length} 份已过期证照`
                              : `企业档案中存在 ${expiredCerts.length} 份已过期证照（当前正文未引用）`}
                          </span>
                        </AlertTitle>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                        >
                          <span>{canWriteCompany ? '管理资质证照库' : '查看资质证照库'}</span>
                          <ArrowRight />
                        </Button>
                      </AlertHeader>

                      <div className="flex w-full flex-col gap-1.5">
                        {expiredCerts.map((cert) => {
                          const slotLabel = CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key;
                          return (
                            <div
                              className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-destructive-border bg-card/80 px-2.5 py-1.5 text-xs"
                              key={cert.asset_id || `${cert.slot_key}-${cert.title}`}
                            >
                              <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-1.5">
                                <Badge variant={cert.referenced ? 'danger' : 'neutral'}>
                                  {cert.referenced ? '正文已引用' : '未引用'}
                                </Badge>
                                <strong>{cert.title || slotLabel}</strong>
                                <span className="text-muted-foreground">
                                  （到期日：{cert.expires_at}，已过期 {cert.days_overdue} 天）
                                </span>
                                {cert.chapters && cert.chapters.length > 0 && (
                                  <span className="text-xs text-muted-foreground">
                                    引用章节：{cert.chapters.slice(0, 3).join('、')}
                                    {cert.chapters.length > 3 ? ` 等 ${cert.chapters.length} 章` : ''}
                                  </span>
                                )}
                              </div>
                              {canWriteCompany ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                  className="shrink-0 h-6 px-2 py-0 text-2xs"
                                >
                                  <Upload />
                                  <span>立即更新证照</span>
                                </Button>
                              ) : (
                                <span className="shrink-0 text-2xs text-destructive">
                                  请联系管理员更新
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {hasBlockingExpired && (
                        <div className="flex w-full items-start gap-2 border-t border-dashed border-t-destructive-border pt-1 md:items-center">
                          <Checkbox
                            id="export-allow-expired-certs"
                            checked={allowExpiredCerts}
                            onCheckedChange={(checked) => setAllowExpiredCerts(checked === true)}
                            className="mt-0.5 border-destructive data-[state=checked]:border-destructive data-[state=checked]:bg-destructive md:mt-0"
                          />
                          <Label
                            htmlFor="export-allow-expired-certs"
                            className="cursor-pointer text-xs font-semibold text-inherit"
                          >
                            我已知悉上述引用的证照已过期，仍允许本次导出内部审阅草稿（正式投递前必须更换有效证照）
                          </Label>
                        </div>
                      )}
                    </Alert>
                  )}

                  {/* 2. 即将到期证照提醒 */}
                  {expiringSoonCerts.length > 0 && (
                    <Alert variant="warning" layout="stacked" className="gap-1.5 px-3 py-2.5">
                      <AlertHeader>
                        <AlertTitle>
                          <Clock className="size-3.5" />
                          <span>证照临期提醒：{expiringSoonCerts.length} 份证照即将到期（请核对投标有效期要求）</span>
                        </AlertTitle>
                      </AlertHeader>
                      <div className="flex w-full flex-col gap-1.5">
                        {expiringSoonCerts.map((cert) => {
                          const slotLabel = CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key;
                          return (
                            <div
                              className="flex flex-wrap items-center justify-between gap-2 text-xs"
                              key={cert.asset_id || `${cert.slot_key}-${cert.title}`}
                            >
                              <span className="min-w-0 flex-[1_1_240px]">
                                · <strong>{cert.title || slotLabel}</strong>
                                {cert.referenced ? '（正文已引用）' : ''}：将于 {cert.expires_at} 到期（剩余 {cert.days_remaining} 天）
                              </span>
                              {canWriteCompany ? (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                  className="h-6 px-2 py-0 text-2xs text-warning-strong hover:not-disabled:text-warning-strong"
                                >
                                  <span>提前更新</span>
                                  <ArrowRight />
                                </Button>
                              ) : (
                                <span className="shrink-0 text-2xs text-warning-strong">
                                  可提醒管理员提前更新
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </Alert>
                  )}

                  {/* 3. 缺失的企业档案字段 */}
                  {missingFields.length > 0 && (
                    <Alert variant="warning" layout="stacked" className="gap-1.5 px-3 py-2.5">
                      <AlertHeader>
                        <AlertTitle className="text-xs">
                          <AlertTriangle className="size-3.5" />
                          <span>
                            缺少 {missingFields.length} 项企业档案字段（导出时将保留为【待补】标记
                            {canWriteCompany ? '' : '，如需补全请联系管理员'}）
                          </span>
                        </AlertTitle>
                        {canWriteCompany ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() =>
                              navigate(
                                buildKnowledgeJumpRoute(
                                  missingFields.some((f) => isSensitivePlaceholderKey(f.placeholder))
                                    ? 'profile_sensitive'
                                    : 'profile',
                                ),
                              )
                            }
                            className="h-6 px-2 py-0 text-2xs"
                          >
                            <span>去补充企业档案</span>
                            <ArrowRight />
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={() => navigate(buildKnowledgeJumpRoute('profile'))}
                            className="h-6 px-2 py-0 text-2xs"
                          >
                            <span>查看企业档案</span>
                            <ArrowRight />
                          </Button>
                        )}
                      </AlertHeader>
                      <div className="flex flex-wrap gap-1.5">
                        {missingFields.map((field) => {
                          const sensitive = isSensitivePlaceholderKey(field.placeholder);
                          return (
                            <Tooltip
                              key={field.placeholder}
                              wrapperClassName="max-w-full"
                              content={`${canWriteCompany ? '点击前往补充' : '查看企业档案（如需补充请联系管理员）：'}「${field.label}」${field.chapters?.length ? `（引用章节：${field.chapters.join('、')}）` : ''}`}
                            >
                              <Button
                                variant="chip"
                                size="sm"
                                type="button"
                                onClick={() =>
                                  navigate(buildKnowledgeJumpRoute(sensitive ? 'profile_sensitive' : 'profile'))
                                }
                                className={cn(
                                  'h-auto max-w-full flex-wrap justify-start px-2 py-1 text-left font-normal whitespace-normal',
                                  sensitive
                                    ? 'border-violet-border text-violet-strong hover:not-disabled:border-violet-border hover:not-disabled:bg-violet-soft hover:not-disabled:text-violet-strong'
                                    : 'border-warning-border text-body hover:not-disabled:border-warning-border hover:not-disabled:bg-warning-soft',
                                )}
                              >
                                {sensitive && <Lock className="size-3" />}
                                <span className="font-medium">{field.label}</span>
                                {field.chapters && field.chapters.length > 0 && (
                                  <span className="text-2xs text-muted-foreground">
                                    ({field.chapters.length}章)
                                  </span>
                                )}
                              </Button>
                            </Tooltip>
                          );
                        })}
                      </div>
                    </Alert>
                  )}

                  {/* 4. 缺失的证照原件项 */}
                  {missingCerts.length > 0 && (
                    <Alert variant="warning" layout="stacked" className="gap-1.5 px-3 py-2.5">
                      <AlertHeader>
                        <AlertTitle className="text-xs">
                          <AlertTriangle className="size-3.5" />
                          <span>
                            {canWriteCompany
                              ? `缺少 ${missingCerts.length} 项正文引用的证照原件（点击即可直达对应证照项上传）`
                              : `缺少 ${missingCerts.length} 项正文引用的证照原件（请联系管理员在资质证照库中补充上传）`}
                          </span>
                        </AlertTitle>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => navigate(buildKnowledgeJumpRoute('assets'))}
                          className="h-6 px-2 py-0 text-2xs"
                        >
                          <span>{canWriteCompany ? '打开资质证照库' : '查看资质证照库'}</span>
                          <ArrowRight />
                        </Button>
                      </AlertHeader>
                      <div className="flex flex-col gap-1.5">
                        {missingCerts.map((cert) => (
                          <div
                            className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-warning-border bg-card px-2.5 py-1.5 text-xs"
                            key={cert.slot_key}
                          >
                            <div className="flex min-w-0 flex-wrap flex-[1_1_240px] items-center gap-1.5">
                              <span className="font-semibold text-foreground">
                                {cert.label || CERT_SLOT_LABELS[cert.slot_key]?.label || cert.slot_key}
                              </span>
                              {cert.chapters && cert.chapters.length > 0 && (
                                <span className="text-xs text-muted-foreground">
                                  引用章节：{cert.chapters.slice(0, 3).join('、')}
                                  {cert.chapters.length > 3 ? ` 等 ${cert.chapters.length} 章` : ''}
                                </span>
                              )}
                            </div>
                            {canWriteCompany ? (
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                onClick={() => navigate(buildKnowledgeJumpRoute('assets', cert.slot_key))}
                                className="shrink-0 h-6 px-2.5 py-0 text-2xs"
                              >
                                <Upload />
                                <span>去上传</span>
                              </Button>
                            ) : (
                              <span className="shrink-0 text-2xs text-warning-strong">
                                请联系管理员补充
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    </Alert>
                  )}

                  {/* 5. 全部就绪状态摘要 */}
                  {missingFields.length === 0 &&
                    missingCerts.length === 0 &&
                    expiredCerts.length === 0 && (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                      >
                        <span>
                          {r.profile_id ? (
                            <>
                              企业档案：<strong>{r.profile_name || selectedProfile?.name || '已绑定'}</strong>
                              {refPlaceholders.length > 0 || refCertSlots.length > 0 ? (
                                <>
                                  {' '}· 正文引用的 <strong>{refPlaceholders.length}</strong> 项企业字段与{' '}
                                  <strong>{refCertSlots.length}</strong> 项证照原件将在导出时自动填充与贴图
                                  {enableWatermark ? '（含防盗用水印）' : ''}。
                                </>
                              ) : (
                                <> · 正文暂未引用企业信息项或证照。</>
                              )}
                            </>
                          ) : (
                            <>正文未引用企业信息项或证照，无需绑定企业档案即可导出。</>
                          )}
                        </span>
                      </div>
                    )}
                </>
              )}

              {/* 6. 需人工补充项定位清单（知识库/企业档案暂无对应真实数据） */}
              {r && pendingManualItems.length > 0 && (
                <Collapsible
                  open={showPendingManualItems}
                  onOpenChange={setShowPendingManualItems}
                  className="w-full"
                >
                  <Alert
                    variant="warning"
                    layout="stacked"
                    role="status"
                    className="gap-2 px-3 py-2.5"
                    aria-label="需人工补充项定位清单"
                  >
                    <AlertHeader>
                      <AlertTitle className="text-xs">
                        <AlertTriangle className="size-3.5" />
                        <span>
                          发现 {pendingManualCount} 处需人工补充内容（知识库/企业档案暂无对应真实数据，系统未编造）
                        </span>
                      </AlertTitle>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => navigate('/knowledge?tab=kb')}
                          className="h-6 px-2 py-0 text-2xs"
                        >
                          <Database />
                          <span>去知识库补充资料</span>
                          <ArrowRight />
                        </Button>
                        <CollapsibleTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            className="h-6 px-2 py-0 text-2xs text-warning-strong hover:not-disabled:text-warning-strong [&[data-state=open]>svg]:rotate-180"
                          >
                            <ChevronDown className="transition-transform duration-200" />
                            <span>
                              {showPendingManualItems
                                ? '收起清单'
                                : `展开清单（${pendingManualCount} 处）`}
                            </span>
                          </Button>
                        </CollapsibleTrigger>
                      </div>
                    </AlertHeader>
                    <AlertDescription className="text-xs leading-relaxed text-body">
                      索引页码及已维护的企业/项目基础信息将在导出时自动填入，以下项目因缺乏真实素材保留待补，请核对位置后补充
                    </AlertDescription>
                    <CollapsibleContent className="w-full">
                      <div className="flex max-h-96 flex-col gap-2.5 overflow-y-auto pr-0.5">
                        {pendingManualGroups.map((group) => (
                          <div
                            key={group.key}
                            className="flex flex-col gap-1.5 rounded-md border border-warning-border/80 bg-card/90 p-2.5"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <BookOpen className="size-3.5 shrink-0 text-warning" />
                              <span className="text-xs font-semibold text-foreground">
                                {group.chapterTitle}
                              </span>
                              <TabsCount>{group.items.length}</TabsCount>
                            </div>
                            <div className="flex flex-col gap-1.5">
                              {group.items.map((item, idx) => {
                                const pathPrefix = [item.chapter_title, item.sub_section]
                                  .filter(Boolean)
                                  .join(' → ');
                                const fullLocation = item.location
                                  ? `${pathPrefix} · ${item.location}`
                                  : pathPrefix;
                                return (
                                  <div
                                    key={`${item.chapter_id}-${item.location}-${item.raw_marker}-${idx}`}
                                    className="flex flex-wrap items-start justify-between gap-2 rounded-sm border border-border bg-card px-2.5 py-2 text-xs"
                                  >
                                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-semibold text-foreground">
                                          {item.label}
                                        </span>
                                        <Badge
                                          variant="warning"
                                          size="sm"
                                          className="max-w-full"
                                          title={fullLocation}
                                        >
                                          <MapPin />
                                          <span className="truncate">{fullLocation}</span>
                                        </Badge>
                                      </div>
                                      {item.snippet && (
                                        <div className="rounded-xs bg-muted/60 px-2 py-1 text-2xs leading-relaxed break-words text-muted-foreground">
                                          {item.snippet}
                                        </div>
                                      )}
                                    </div>
                                    <div className="flex shrink-0 flex-nowrap items-center gap-1.5 max-md:w-full max-md:justify-end max-md:border-t max-md:border-muted max-md:pt-2">
                                      <Button
                                        variant="soft"
                                        size="sm"
                                        type="button"
                                        onClick={() => handleJumpToPendingManualItem(item)}
                                      >
                                        <PenTool />
                                        <span>前往该章补充</span>
                                      </Button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </CollapsibleContent>
                  </Alert>
                </Collapsible>
              )}
            </div>
          );
        })()}

        {/* 合规审查门禁风险提示 */}
        {needsRiskConfirm && (
          <Alert variant="warning" layout="stacked">
            <AlertHeader>
              <AlertTitle className="gap-2">
                <AlertTriangle className="size-4" />
                <span>合规审查未通过：废标自查尚有未通过项，直接投递存在废标风险</span>
              </AlertTitle>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => {
                  if (selectedProjectId) setCurrentProject(selectedProjectId);
                  navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}&checkType=selfcheck`);
                }}
              >
                <span>前往合规审查处理</span>
                <ArrowRight />
              </Button>
            </AlertHeader>
            {selfcheckGate.blockingReasons.length > 0 && (
              <div className="text-xs leading-normal">
                阻断原因：{selfcheckGate.blockingReasons.slice(0, 4).join('；')}
                {selfcheckGate.blockingReasons.length > 4 ? ` 等 ${selfcheckGate.blockingReasons.length} 项` : ''}
              </div>
            )}
            <div className="flex items-start gap-2 md:items-center">
              <Checkbox
                id="export-ack-risk-before-export"
                checked={ackRiskBeforeExport}
                onCheckedChange={(checked) => setAckRiskBeforeExport(checked === true)}
                className="mt-0.5 border-warning-strong data-[state=checked]:border-warning data-[state=checked]:bg-warning md:mt-0"
              />
              <Label
                htmlFor="export-ack-risk-before-export"
                className="cursor-pointer text-xs font-medium text-inherit"
              >
                我已知悉上述自查风险，仍需先导出当前版本用于内部审阅或线下完善
              </Label>
            </div>
          </Alert>
        )}

        {selfcheckGate.loaded && selfcheckGate.canSubmit === true && (
          <Alert variant="success">
            <CheckCircle2 />
            <AlertDescription>
              合规审查已通过
              {selfcheckGate.manualConfirmRequired > 0
                ? `，另有 ${selfcheckGate.manualConfirmRequired} 项线下盖章/密封项请在投递前人工核对`
                : ''}
              。
            </AlertDescription>
          </Alert>
        )}

        {!chaptersAllReady && totalChapters > 0 && (
          <Alert variant="warning" layout="stacked" className="gap-2 px-3.5 py-3">
            <AlertHeader>
              <AlertTitle className="gap-2">
                <AlertTriangle className="size-4" />
                <span>
                  正式导出已拦截：当前章节完整度 {progressRatio}（{unreadyChapters.length} 章未就绪
                  {partialCount > 0 ? `，含 ${partialCount} 章半途草稿` : ''}）
                </span>
              </AlertTitle>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => navigate('/generate?tab=generate')}
              >
                <PenTool />
                <span>前往补全未就绪章节</span>
              </Button>
            </AlertHeader>
            <div className="flex flex-col gap-1.5 text-xs">
              {unreadyChapters.slice(0, 6).map((item) => (
                <div
                  key={item.chapter_id || item.title}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge variant={item.status === 'partial' ? 'warning' : 'neutral'} size="sm">
                      {item.status === 'partial' ? '半章草稿' : item.status === 'failed' ? '生成失败' : '缺章/未完成'}
                    </Badge>
                    <strong>{item.title}</strong>
                    <span className="text-muted-foreground">· {item.reason}</span>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    onClick={() => handleJumpToUnreadyChapter(item)}
                    className="h-6 shrink-0 px-2 py-0 text-2xs"
                  >
                    <PenTool className="size-3" />
                    <span>前往补全</span>
                  </Button>
                </div>
              ))}
              {unreadyChapters.length > 6 && (
                <div className="text-muted-foreground">另有 {unreadyChapters.length - 6} 章未就绪</div>
              )}
            </div>
            {canDraftExport && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-t-warning-border pt-2">
                <span className="text-xs text-muted-foreground">
                  如需内部审阅，可显式执行草稿导出（文件与页眉自动标注「草稿」，且不会将项目标为已完成）：
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={draftExportDisabled}
                    onClick={() => void handleExportProjectFile('docx', { isDraft: true })}
                  >
                    <Download />
                    <span>草稿导出 Word</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={draftExportDisabled}
                    onClick={() => void handleExportProjectFile('pdf', { isDraft: true })}
                  >
                    <FileText />
                    <span>草稿导出 PDF</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={draftExportDisabled}
                    onClick={() => void handleExportProjectFile('zip', { isDraft: true })}
                  >
                    <Archive />
                    <span>草稿打包 ZIP</span>
                  </Button>
                </div>
              </div>
            )}
          </Alert>
        )}

        {/* 导出操作区：明确单一主次层级 */}
        <div
          className="grid grid-cols-1 gap-3 md:grid-cols-3"
        >
          {/* 核心主导出：Word (.docx) */}
          <div
            className="flex flex-col justify-between gap-3 rounded-lg border border-primary-border bg-primary-soft/50 px-4 py-3.5"
          >
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-base font-semibold text-foreground">Word 正式标书</span>
                <Badge variant="primary">主交付格式</Badge>
              </div>
              <div className="text-xs leading-normal text-muted-foreground">
                可编辑 .docx，便于签章与微调
              </div>
            </div>
            <Button
              variant="primary"
              size="lg"
              type="button"
              onClick={() => handleExportProjectFile('docx')}
              disabled={exportDisabled}
              className="w-full max-md:min-h-11"
            >
              <Download />
              <span>{exportingType === 'docx' ? '导出 Word 中...' : '导出 Word (.docx)'}</span>
            </Button>
          </div>

          {/* 次级导出：PDF */}
          <div
            className="flex flex-col justify-between gap-3 rounded-lg border bg-card px-4 py-3.5"
          >
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-base font-semibold text-foreground">定稿 PDF 文档</span>
                <Badge variant="neutral">带目录书签</Badge>
              </div>
              <div className="text-xs leading-normal text-muted-foreground">
                锁定版心与字体，适合平台直传
              </div>
            </div>
            <Button
              variant="soft"
              size="lg"
              type="button"
              onClick={() => handleExportProjectFile('pdf')}
              disabled={exportDisabled}
              className="w-full max-md:min-h-11"
            >
              <FileText />
              <span>{exportingType === 'pdf' ? '导出 PDF 中...' : '导出 PDF (.pdf)'}</span>
            </Button>
          </div>

          {/* 次级导出：ZIP 归档 */}
          <div
            className="flex flex-col justify-between gap-3 rounded-lg border bg-card px-4 py-3.5"
          >
            <div>
              <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                <span className="text-base font-semibold text-foreground">归档压缩包</span>
                <Badge variant="neutral">Word + PDF</Badge>
              </div>
              <div className="text-xs leading-normal text-muted-foreground">
                含双格式交付件，便于审阅归档
              </div>
            </div>
            <Button
              variant="secondary"
              size="lg"
              type="button"
              onClick={() => handleExportProjectFile('zip')}
              disabled={exportDisabled}
              className="w-full max-md:min-h-11"
            >
              <Archive />
              <span>{exportingType === 'zip' ? '打包导出中...' : '打包下载 ZIP'}</span>
            </Button>
          </div>
        </div>

        {/* 导出进度条 */}
        {exportingType && (() => {
          const pct = Math.min(100, Math.max(8, Math.round((exportTaskProgress?.progress ?? 0.15) * 100)));
          return (
            <div
              className="flex flex-col gap-2 rounded-lg border border-primary-border bg-primary-soft/50 px-4 py-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2 text-sm font-semibold text-primary-strong">
                  <Spinner className="size-4" aria-hidden="true" />
                  <span>{exportTaskProgress?.message || '正在组装并生成标书交付文件...'}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant="primary" className="tabular-nums">
                    {pct}%
                  </Badge>
                  {typeof exportTaskProgress?.elapsedSeconds === 'number' && exportTaskProgress.elapsedSeconds > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      已耗时 {exportTaskProgress.elapsedSeconds.toFixed(1)}s
                    </span>
                  )}
                  {exportTaskProgress?.taskId && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => void handleCancelExportPageTask(exportTaskProgress.taskId, 'export')}
                      className="h-6 px-2 py-0"
                    >
                      <X />
                      <span>取消导出</span>
                    </Button>
                  )}
                </div>
              </div>
              <Progress value={pct} tone="primary" aria-label="标书导出进度" />
            </div>
          );
        })()}

        {/* 后台或本次已就绪文件下载入口 */}
        {readyExportDownload && readyExportDownload.projectId === selectedProjectId && !exportingType && (
          <Alert variant={readyExportDownload.isDraft ? 'warning' : 'success'}>
            {readyExportDownload.isDraft ? <AlertTriangle /> : <CheckCircle2 />}
            <AlertDescription className="wrap-anywhere">
              {readyExportDownload.isDraft ? '【草稿版本 · 严禁正式投递】' : ''}
              {typeof readyExportDownload.downloadedKb === 'number'
                ? `《${readyExportDownload.filename}》已开始下载（${readyExportDownload.downloadedKb} KB）`
                : readyExportDownload.fromBackground
                  ? `上次导出的《${readyExportDownload.filename}》已在后台生成完成`
                  : `《${readyExportDownload.filename}》已生成`}
            </AlertDescription>
            <AlertAction>
            <Button
              variant="primary"
              size="sm"
              type="button"
              disabled={downloadingReadyFile}
              onClick={() =>
                void downloadExportTaskFile(
                  readyExportDownload.projectId,
                  readyExportDownload.taskId,
                  readyExportDownload.filename,
                  readyExportDownload.exportType,
                )
              }
              className="shrink-0"
            >
              {downloadingReadyFile ? <Spinner aria-hidden="true" className="size-3.5" /> : <Download />}
              <span>
                {downloadingReadyFile
                  ? '正在下载...'
                  : typeof readyExportDownload.downloadedKb === 'number'
                    ? '重新下载'
                    : '下载文件'}
              </span>
            </Button>
            </AlertAction>
          </Alert>
        )}

        {exportMsg && (
          <Alert variant={exportMsg.type === 'success' ? 'success' : 'danger'}>
            {exportMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
            <AlertDescription>{exportMsg.text}</AlertDescription>
          </Alert>
        )}

        {/* 分册独立导出（依据招标要求由 AI 自动分册，支持持续 AI 微调与人工编辑） */}
        <div
          className="flex flex-col gap-3 rounded-lg border border-teal-border/80 bg-teal-soft/30 px-4 py-3.5"
          aria-label="分册独立导出"
        >
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <Layers className="size-4 text-teal" />
              <span className="text-base font-semibold text-foreground">
                分册独立导出（拆分为多个 Word 文件）
              </span>
              <Badge variant="teal" size="sm">独立封面 · 独立目录 · 独立页码</Badge>
            </div>
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">
              依据招标文件分册与装订要求，通过 AI 一键生成分册方案（并同步复核建议样式模板）；生成后可继续用自然语言让 AI 多轮局部微调，或手动改名与调整章节归属，最终拆分为多个完全独立的 .docx 文件，严禁串册。
            </p>
          </div>

          {chapters.length > 0 && (
            <div className="flex flex-col gap-2.5">
              {/* 招标分册要求与样式模板提示 */}
              {(() => {
                const tenderReq = volumePlanContext?.tender_requirements;
                const tplHint = volumePlanContext?.template_hint;
                const detectedVolumes = tenderReq?.detected_volumes || [];
                const subNotes = tenderReq?.submission_notes || [];
                const hasDetails = Boolean(
                  tenderReq?.copies_and_sealing ||
                    tenderReq?.sealing_requirements ||
                    subNotes.length > 0,
                );
                const showBanner = Boolean(
                  tenderReq?.has_explicit_requirements ||
                    volumePlanContext?.outline_has_explicit_volumes ||
                    tplHint?.hint,
                );
                if (!showBanner && !volumePlanContextLoading) return null;
                return (
                  <div className="flex flex-col gap-2 rounded-md border border-border/80 bg-card/90 px-3 py-2.5">
                    {volumePlanContextLoading && !volumePlanContext ? (
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Spinner aria-hidden="true" className="size-3.5" />
                        <span>正在读取招标文件分册与装订要求...</span>
                      </div>
                    ) : (
                      <>
                        {(tenderReq?.has_explicit_requirements ||
                          volumePlanContext?.outline_has_explicit_volumes) && (
                          <div className="flex flex-col gap-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <BookOpen className="size-3.5 text-teal" />
                                <span className="text-xs font-semibold text-foreground">
                                  招标文件分册依据
                                </span>
                                {volumePlanContext?.outline_has_explicit_volumes && (
                                  <Badge variant="success" size="sm">目录已按分册锁定</Badge>
                                )}
                                {detectedVolumes.map((volName, vIdx) => (
                                  <Badge key={`${volName}-${vIdx}`} variant="teal" size="sm">
                                    {volName}
                                  </Badge>
                                ))}
                              </div>
                              {hasDetails && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() => setShowTenderVolumeDetails((prev) => !prev)}
                                  className="h-6 px-2 text-2xs"
                                >
                                  {showTenderVolumeDetails ? <ChevronDown /> : <ChevronRight />}
                                  <span>{showTenderVolumeDetails ? '收起装订条款' : '查看装订条款'}</span>
                                </Button>
                              )}
                            </div>
                            {tenderReq?.summary && (
                              <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                                {tenderReq.summary}
                              </p>
                            )}
                            {hasDetails && (
                              <Collapsible
                                open={showTenderVolumeDetails}
                                onOpenChange={setShowTenderVolumeDetails}
                              >
                                <CollapsibleContent>
                                  <div className="mt-1 flex flex-col gap-1 rounded-sm border border-border/70 bg-muted/25 px-2.5 py-2 text-2xs leading-relaxed text-body">
                                    {tenderReq?.copies_and_sealing && (
                                      <div>
                                        <span className="font-semibold text-foreground">份数与分册装订：</span>
                                        <span>{tenderReq.copies_and_sealing}</span>
                                      </div>
                                    )}
                                    {tenderReq?.sealing_requirements && (
                                      <div>
                                        <span className="font-semibold text-foreground">密封封装要求：</span>
                                        <span>{tenderReq.sealing_requirements}</span>
                                      </div>
                                    )}
                                    {subNotes.map((note, nIdx) => (
                                      <div key={`${note.topic}-${nIdx}`}>
                                        <span className="font-semibold text-foreground">
                                          {note.clause_no ? `[${note.clause_no}] ` : ''}
                                          {note.topic}：
                                        </span>
                                        <span>{note.requirement}</span>
                                      </div>
                                    ))}
                                  </div>
                                </CollapsibleContent>
                              </Collapsible>
                            )}
                          </div>
                        )}
                        {tplHint?.hint && (
                          <div className="flex items-start gap-1.5 text-2xs leading-relaxed text-muted-foreground">
                            <FileText className="mt-0.5 size-3.5 shrink-0 text-primary" />
                            <span>{tplHint.hint}</span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })()}

              {/* AI 智能分册与多轮微调面板 */}
              {(() => {
                const hasVolumePlan = volumeGroups.length > 0;
                return (
                  <div className="flex flex-col gap-2 rounded-md border border-primary-border/70 bg-card px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Sparkles className="size-3.5 text-primary" />
                        <span className="text-xs font-semibold text-foreground">
                          {hasVolumePlan ? 'AI 持续微调分册方案' : 'AI 智能分册'}
                        </span>
                        <Badge variant="primary" size="sm">
                          {hasVolumePlan ? '在当前方案上局部修改 · 不推倒重排' : '读取招标要求 · 支持指定几册与拆法'}
                        </Badge>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-2xs text-muted-foreground">目标册数：</span>
                        <Select
                          value={aiVolumeTargetCount}
                          onValueChange={(nextVal) => {
                            setAiVolumeTargetCount(nextVal);
                            setAiVolumePlanError('');
                            if (selectedProjectId) {
                              patchProjectSnapshot(selectedProjectId, { aiVolumeTargetCount: nextVal });
                            }
                          }}
                          disabled={aiVolumePlanning || volumeExporting}
                        >
                          <SelectTrigger
                            size="sm"
                            className="w-32"
                            aria-label="AI 目标分册数量"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={AI_VOLUME_COUNT_AUTO}>AI 自动判断</SelectItem>
                            {[2, 3, 4, 5, 6].map((cnt) => (
                              <SelectItem
                                key={cnt}
                                value={String(cnt)}
                                disabled={chapters.length < cnt}
                              >
                                {`分为 ${cnt} 册`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <div className="min-w-0 flex-1">
                        <Textarea
                          rows={2}
                          value={aiVolumeInstruction}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAiVolumeInstruction(val);
                            setAiVolumePlanError('');
                            if (selectedProjectId) {
                              patchProjectSnapshot(selectedProjectId, { aiVolumeInstruction: val });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              (e.metaKey || e.ctrlKey) &&
                              e.key === 'Enter' &&
                              !e.nativeEvent.isComposing
                            ) {
                              e.preventDefault();
                              void handleRunAiVolumePlan({ mode: hasVolumePlan ? 'refine' : 'fresh' });
                            }
                          }}
                          disabled={aiVolumePlanning || volumeExporting}
                          aria-label="AI 分册自定义要求"
                          placeholder={
                            hasVolumePlan
                              ? '觉得哪里不合适？继续告诉 AI 怎么改（例如：把售后服务移到技术册、合并第1和第2册、把第3册改名为价格文件；Ctrl/Cmd+Enter 快速执行）'
                              : '可选：告诉 AI 分成几册、每册放哪些章节（例如：分成4册：资格、商务、技术、报价；留空直接按招标要求与目录结构自动生成，Ctrl/Cmd+Enter 快速执行）'
                          }
                          className="min-h-14 text-xs"
                        />
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 self-end">
                        <Button
                          variant="soft"
                          size="sm"
                          type="button"
                          disabled={aiVolumePlanning || volumeExporting || chapters.length === 0}
                          onClick={() =>
                            void handleRunAiVolumePlan({ mode: hasVolumePlan ? 'refine' : 'fresh' })
                          }
                          className="sm:h-9 sm:px-3.5"
                        >
                          {aiVolumePlanning ? <Spinner aria-hidden="true" /> : <Sparkles />}
                          <span>
                            {aiVolumePlanning
                              ? 'AI 编排中...'
                              : hasVolumePlan
                                ? 'AI 继续调整'
                                : 'AI 智能分册'}
                          </span>
                        </Button>
                        {hasVolumePlan && (
                          <Tooltip content="放弃当前分组约束，让 AI 从零重新生成分册方案">
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={aiVolumePlanning || volumeExporting}
                              onClick={() => void handleRunAiVolumePlan({ mode: 'fresh' })}
                              className="sm:h-9"
                            >
                              <RefreshCw />
                              <span>重新生成</span>
                            </Button>
                          </Tooltip>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        {hasVolumePlan ? '快捷微调：' : '快捷要求：'}
                      </span>
                      {!hasVolumePlan
                        ? AI_VOLUME_INITIAL_QUICK_PROMPTS.map((item) => (
                            <Button
                              key={item.label}
                              variant="chip"
                              size="sm"
                              type="button"
                              disabled={aiVolumePlanning || volumeExporting}
                              className="h-6 px-2 text-2xs"
                              onClick={() => {
                                const nextCount =
                                  item.targetCount !== AI_VOLUME_COUNT_AUTO &&
                                  Number.parseInt(item.targetCount, 10) <= chapters.length
                                    ? item.targetCount
                                    : AI_VOLUME_COUNT_AUTO;
                                setAiVolumeInstruction(item.instruction);
                                setAiVolumeTargetCount(nextCount);
                                setAiVolumePlanError('');
                                if (selectedProjectId) {
                                  patchProjectSnapshot(selectedProjectId, {
                                    aiVolumeInstruction: item.instruction,
                                    aiVolumeTargetCount: nextCount,
                                  });
                                }
                                if (item.runImmediately) {
                                  void handleRunAiVolumePlan({
                                    instruction: item.instruction,
                                    targetCount: nextCount,
                                    mode: 'fresh',
                                  });
                                }
                              }}
                            >
                              <span>{item.label}</span>
                            </Button>
                          ))
                        : AI_VOLUME_REFINE_QUICK_PROMPTS.map((item) => (
                            <Button
                              key={item.label}
                              variant="chip"
                              size="sm"
                              type="button"
                              disabled={aiVolumePlanning || volumeExporting}
                              className="h-6 px-2 text-2xs"
                              onClick={() => {
                                setAiVolumeInstruction(item.instruction);
                                setAiVolumePlanError('');
                                if (selectedProjectId) {
                                  patchProjectSnapshot(selectedProjectId, {
                                    aiVolumeInstruction: item.instruction,
                                  });
                                }
                              }}
                            >
                              <span>{item.label}</span>
                            </Button>
                          ))}
                    </div>

                    {aiVolumePlanning && (() => {
                      const pct = Math.min(
                        100,
                        Math.max(8, Math.round((aiVolumePlanProgress?.progress ?? 0.12) * 100)),
                      );
                      return (
                        <div
                          role="status"
                          className="flex flex-col gap-2 rounded-md border border-primary-border bg-primary-soft/50 px-3 py-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-[1_1_220px] items-center gap-2 text-xs font-medium text-primary-strong">
                              <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                              <span className="truncate">
                                {aiVolumePlanProgress?.message || '正在调用 AI 智能编排分册方案...'}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <Badge variant="primary" size="sm" className="tabular-nums">
                                {pct}%
                              </Badge>
                              {typeof aiVolumePlanProgress?.elapsedSeconds === 'number' &&
                                aiVolumePlanProgress.elapsedSeconds > 0 && (
                                  <span className="text-2xs text-muted-foreground tabular-nums">
                                    已耗时 {Math.round(aiVolumePlanProgress.elapsedSeconds)}s
                                  </span>
                                )}
                              {aiVolumePlanProgress?.taskId && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  type="button"
                                  onClick={() =>
                                    void handleCancelExportPageTask(
                                      aiVolumePlanProgress.taskId,
                                      'volume_plan',
                                    )
                                  }
                                  className="h-6 px-2 text-2xs"
                                >
                                  取消
                                </Button>
                              )}
                            </div>
                          </div>
                          <Progress value={pct} className="h-1.5" />
                        </div>
                      );
                    })()}

                    {aiVolumePlanError && (
                      <Alert variant="danger" role="alert">
                        <AlertTriangle />
                        <AlertDescription className="text-xs">{aiVolumePlanError}</AlertDescription>
                      </Alert>
                    )}

                    {aiVolumePlanSummary && !aiVolumePlanning && hasVolumePlan && (
                      <Alert variant="info" role="status" layout="stacked" className="gap-1.5 px-3 py-2">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <Sparkles className="size-3.5 shrink-0 text-primary" />
                          <span className="font-medium text-foreground">{aiVolumePlanSummary}</span>
                          {aiVolumePlanIsRefinement && (
                            <Badge variant="violet" size="sm">局部微调</Badge>
                          )}
                          {aiVolumePlanAppliedTender && (
                            <Badge variant="teal" size="sm">已结合招标要求</Badge>
                          )}
                          {aiVolumePlanAppliedUser && (
                            <Badge variant="primary" size="sm">已应用您的要求</Badge>
                          )}
                        </div>
                        {aiVolumePlanWarnings.length > 0 && (
                          <div className="flex flex-col gap-0.5 text-2xs text-muted-foreground">
                            {aiVolumePlanWarnings.map((w, wIdx) => (
                              <span key={`ai-warn-${wIdx}`}>· {w}</span>
                            ))}
                          </div>
                        )}
                      </Alert>
                    )}
                  </div>
                );
              })()}

              {/* 尚未生成分册方案时：不预先铺出无效预览列表，提供清晰引导与手动入口 */}
              {volumeGroups.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-dashed border-border/80 bg-card/70 px-3.5 py-3">
                  <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
                    <span className="text-xs font-medium text-foreground">
                      尚未生成分册方案（当前目录共 {chapters.length} 个顶层章节）
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      点击上方「AI 智能分册」后将在此展示分册编排结果，随后可继续让 AI 微调或手动修改；也可直接手动新建分册。
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {volumeGroupHistory.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={volumeExporting || aiVolumePlanning}
                        onClick={handleUndoVolumePlan}
                      >
                        <RotateCcw />
                        <span>恢复上一步</span>
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={volumeExporting || aiVolumePlanning}
                      onClick={handleAddVolumeGroup}
                    >
                      <Plus />
                      <span>手动新建分册</span>
                    </Button>
                  </div>
                </div>
              ) : (
                /* 已生成分册方案：顶部状态工具栏 */
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card/85 px-3 py-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-foreground">当前分册编排</span>
                    {volumePlanOrigin === 'ai' ? (
                      <Badge variant="teal" size="sm">AI 智能编排</Badge>
                    ) : (
                      <Badge variant="violet" size="sm">已人工调整</Badge>
                    )}
                    <span className="text-xs text-muted-foreground tabular-nums">
                      顶层 {chapters.length} 章 · 已编排 {nonEmptyVolumeGroups.length} 册
                    </span>
                    {volumePlanSaving ? (
                      <Badge variant="neutral" size="sm">
                        <Spinner aria-hidden="true" className="size-3" />
                        <span>保存中...</span>
                      </Badge>
                    ) : volumePlanSaveError ? (
                      <Badge variant="danger" size="sm">自动保存失败</Badge>
                    ) : volumePlanSavedAt ? (
                      <Badge variant="success" size="sm" className="tabular-nums">
                        <Save className="size-3" />
                        <span>已保存 · {formatVolumeSavedTime(volumePlanSavedAt)}</span>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {volumeGroupHistory.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={volumeExporting || aiVolumePlanning}
                        onClick={handleUndoVolumePlan}
                      >
                        <RotateCcw />
                        <span>撤销上一步</span>
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      disabled={volumeExporting || aiVolumePlanning}
                      onClick={handleClearVolumePlan}
                      className="text-muted-foreground hover:not-disabled:text-destructive"
                    >
                      <X />
                      <span>清空方案</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={volumeExporting || aiVolumePlanning}
                      onClick={handleAddVolumeGroup}
                    >
                      <Plus />
                      <span>新增分册</span>
                    </Button>
                  </div>
                </div>
              )}

              {/* 分册编排列表 */}
              {volumeGroups.length > 0 && (
                <div
                  className={cn(
                    'flex flex-col gap-2',
                    volumeGroups.length > 4 && 'max-h-[32rem] overflow-y-auto pr-1',
                  )}
                >
                  {volumeGroups.map((group, idx) => {
                    const groupChapters = group.chapterIds
                      .map((id) => chapterById.get(id))
                      .filter((ch): ch is ChapterInfo => Boolean(ch));
                    const groupWords = groupChapters.reduce((sum, ch) => sum + (ch.word_count || 0), 0);
                    const groupUnreadyCount = groupChapters.filter(
                      (ch) => !isChapterGenerated(ch) || unreadyChapterIdSet.has(ch.id),
                    ).length;
                    const isEmptyGroup = groupChapters.length === 0;

                    return (
                      <div
                        key={group.id}
                        className={cn(
                          'flex flex-col gap-2 rounded-md border bg-card px-3 py-2.5',
                          isEmptyGroup && 'border-dashed bg-muted/35',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-[1_1_240px] flex-wrap items-center gap-2">
                            <Badge variant={isEmptyGroup ? 'neutral' : 'teal'} size="sm" className="tabular-nums">
                              第 {String(idx + 1).padStart(2, '0')} 册
                            </Badge>
                            <Input
                              size="sm"
                              value={group.title}
                              onChange={(e) => handleRenameVolumeGroup(group.id, e.target.value)}
                              disabled={volumeExporting}
                              placeholder={`第${idx + 1}分册`}
                              aria-label={`第 ${idx + 1} 册名称`}
                              className="w-52 max-w-full font-medium sm:w-64"
                            />
                            {isEmptyGroup ? (
                              <Badge variant="neutral" size="sm">空分册 · 导出时跳过</Badge>
                            ) : (
                              <>
                                <Badge variant="neutral" size="sm" className="tabular-nums">
                                  {groupChapters.length} 章 · {groupWords.toLocaleString()} 字
                                </Badge>
                                {groupUnreadyCount > 0 && (
                                  <Badge variant="warning" size="sm" className="tabular-nums">
                                    {groupUnreadyCount} 章未就绪
                                  </Badge>
                                )}
                              </>
                            )}
                          </div>
                          <Tooltip content="删除该分册（所含章节将移入未分配列表）">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              type="button"
                              disabled={volumeExporting}
                              onClick={() => handleDeleteVolumeGroup(group.id)}
                              aria-label={`删除分册 ${group.title.trim() || `第${idx + 1}分册`}`}
                              className="text-muted-foreground hover:not-disabled:text-destructive"
                            >
                              <Trash2 />
                            </Button>
                          </Tooltip>
                        </div>

                        {group.reason && !isEmptyGroup && (
                          <p className="m-0 text-2xs leading-relaxed text-muted-foreground">
                            AI 编排依据：{group.reason}
                          </p>
                        )}

                        {isEmptyGroup ? (
                          <div className="rounded-sm border border-dashed border-border/80 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground">
                            暂未分配章节，可在其他分册或下方未分配列表中选择归入本册；保持为空则导出时自动跳过。
                          </div>
                        ) : (
                          <div className="divide-y divide-border/60 rounded-sm border border-border/70 bg-muted/20">
                            {groupChapters.map((ch) => {
                              const orderIdx = (chapterOrderMap.get(ch.id) ?? 0) + 1;
                              const chReady = isChapterGenerated(ch) && !unreadyChapterIdSet.has(ch.id);
                              const chPartial = isChapterPartial(ch);
                              const chHasDraft = hasChapterDraftContent(ch);
                              return (
                                <div
                                  key={ch.id}
                                  className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5"
                                >
                                  <div className="flex min-w-0 flex-[1_1_220px] items-center gap-2">
                                    <span className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums">
                                      {String(orderIdx).padStart(2, '0')}
                                    </span>
                                    <span
                                      className="truncate text-xs font-medium text-foreground"
                                      title={ch.title}
                                    >
                                      {ch.title}
                                    </span>
                                    {chReady ? (
                                      <Badge variant="success" size="sm">已完成</Badge>
                                    ) : chPartial ? (
                                      <Badge variant="warning" size="sm">半章草稿</Badge>
                                    ) : chHasDraft ? (
                                      <Badge variant="warning" size="sm">草稿</Badge>
                                    ) : (
                                      <Badge variant="danger" size="sm">未生成</Badge>
                                    )}
                                    {(ch.word_count || 0) > 0 && (
                                      <span className="hidden shrink-0 text-2xs text-muted-foreground tabular-nums sm:inline">
                                        {(ch.word_count || 0).toLocaleString()} 字
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <Select
                                      value={group.id}
                                      onValueChange={(nextTarget) =>
                                        handleAssignChapterToVolume(ch.id, nextTarget)
                                      }
                                      disabled={volumeExporting}
                                    >
                                      <SelectTrigger
                                        size="sm"
                                        className="w-40 sm:w-48"
                                        aria-label={`调整「${ch.title}」所属分册`}
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {volumeGroups.map((optGroup, optIdx) => (
                                          <SelectItem key={optGroup.id} value={optGroup.id}>
                                            {`第 ${String(optIdx + 1).padStart(2, '0')} 册 · ${optGroup.title.trim() || `第${optIdx + 1}分册`}`}
                                          </SelectItem>
                                        ))}
                                        <SelectItem value={VOLUME_UNASSIGNED_SELECT_VALUE}>
                                          移出分册（暂不导出）
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                    <Tooltip content="移出当前分册">
                                      <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        type="button"
                                        disabled={volumeExporting}
                                        onClick={() =>
                                          handleAssignChapterToVolume(ch.id, VOLUME_UNASSIGNED_SELECT_VALUE)
                                        }
                                        aria-label={`移出章节 ${ch.title}`}
                                      >
                                        <X />
                                      </Button>
                                    </Tooltip>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 未分配章节温和提示（仅在已有分册编排时显示，避免初始空态打扰） */}
              {volumeGroups.length > 0 && unassignedChapters.length > 0 && (
                <Alert variant="warning" layout="stacked" className="gap-2 px-3 py-2.5">
                  <AlertHeader>
                    <AlertTitle className="text-xs">
                      <AlertTriangle className="size-3.5" />
                      <span>
                        还有 {unassignedChapters.length} 个顶层章节尚未分配到任何分册（未分配章节本次不会导出）
                      </span>
                    </AlertTitle>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={volumeExporting}
                      onClick={handleAssignAllUnassignedToLast}
                    >
                      <span>{volumeGroups.length > 0 ? '一键归入最后一册' : '新建分册并归入全部'}</span>
                    </Button>
                  </AlertHeader>
                  <div className="flex flex-col gap-1.5">
                    {unassignedChapters.map((ch) => {
                      const orderIdx = (chapterOrderMap.get(ch.id) ?? 0) + 1;
                      const chReady = isChapterGenerated(ch) && !unreadyChapterIdSet.has(ch.id);
                      const chPartial = isChapterPartial(ch);
                      const chHasDraft = hasChapterDraftContent(ch);
                      return (
                        <div
                          key={ch.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-warning-border/70 bg-card/90 px-2.5 py-1.5"
                        >
                          <div className="flex min-w-0 flex-[1_1_200px] items-center gap-2">
                            <span className="shrink-0 text-2xs font-medium text-muted-foreground tabular-nums">
                              {String(orderIdx).padStart(2, '0')}
                            </span>
                            <span
                              className="truncate text-xs font-medium text-foreground"
                              title={ch.title}
                            >
                              {ch.title}
                            </span>
                            {chReady ? (
                              <Badge variant="success" size="sm">已完成</Badge>
                            ) : chPartial ? (
                              <Badge variant="warning" size="sm">半章草稿</Badge>
                            ) : chHasDraft ? (
                              <Badge variant="warning" size="sm">草稿</Badge>
                            ) : (
                              <Badge variant="danger" size="sm">未生成</Badge>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {volumeGroups.length > 0 ? (
                              <Select
                                value=""
                                onValueChange={(targetId) => {
                                  if (targetId) {
                                    handleAssignChapterToVolume(ch.id, targetId);
                                  }
                                }}
                                disabled={volumeExporting}
                              >
                                <SelectTrigger
                                  size="sm"
                                  className="w-40 sm:w-48"
                                  aria-label={`将「${ch.title}」归入分册`}
                                >
                                  <SelectValue placeholder="选择归入分册..." />
                                </SelectTrigger>
                                <SelectContent>
                                  {volumeGroups.map((optGroup, optIdx) => (
                                    <SelectItem key={optGroup.id} value={optGroup.id}>
                                      {`第 ${String(optIdx + 1).padStart(2, '0')} 册 · ${optGroup.title.trim() || `第${optIdx + 1}分册`}`}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                type="button"
                                disabled={volumeExporting}
                                onClick={() => handleAddVolumeWithChapter(ch.id, ch.title)}
                              >
                                <Plus />
                                <span>新建分册放入</span>
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Alert>
              )}

              {/* 已创建分册但全为空时的明确阻止提示 */}
              {volumeGroups.length > 0 && nonEmptyVolumeGroups.length === 0 && (
                <Alert variant="danger" role="alert">
                  <AlertTriangle />
                  <AlertDescription className="text-xs">
                    当前已创建的分册均未分配章节，无法执行分册导出。请点击上方「AI 智能分册」自动编排，或从上方未分配列表中将章节归入分册。
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          {/* 分册导出操作底栏 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-teal-border/60 pt-3">
            <div className="flex min-w-0 flex-[1_1_220px] flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {chapters.length === 0 ? (
                <span>当前项目暂无顶层章节，请先生成目录与章节正文。</span>
              ) : volumeGroups.length === 0 ? (
                <span>请先点击上方「AI 智能分册」生成分册方案后再导出。</span>
              ) : nonEmptyVolumeGroups.length === 0 ? (
                <span className="text-destructive">当前分册均未分配章节，暂无法导出</span>
              ) : (
                <span className="tabular-nums">
                  本次将导出 <strong className="text-foreground">{nonEmptyVolumeGroups.length}</strong> 个独立分册（包含{' '}
                  <strong className="text-foreground">{assignedChapters.length}</strong>/{chapters.length} 个顶层章节
                  {volumePlanOrigin === 'ai' ? ' · AI 智能编排' : ' · 已人工调整'}
                  {emptyVolumeGroupCount > 0 ? ` · 自动跳过 ${emptyVolumeGroupCount} 个空分册` : ''}）
                </span>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2.5">
              <div className="inline-flex items-center gap-1.5">
                <Checkbox
                  id="export-volume-include-pdf"
                  checked={volumeIncludePdf}
                  disabled={volumeExporting || (volumeFormalExportDisabled && volumeDraftExportDisabled)}
                  onCheckedChange={(checked) => {
                    const nextVal = checked === true;
                    setVolumeIncludePdf(nextVal);
                    if (selectedProjectId) {
                      patchProjectSnapshot(selectedProjectId, { volumeIncludePdf: nextVal });
                    }
                  }}
                />
                <Label
                  htmlFor="export-volume-include-pdf"
                  className="cursor-pointer text-xs font-medium text-body"
                >
                  同时生成各分册 PDF
                </Label>
              </div>
              {!volumeAssignedAllReady && volumeCanDraftExport && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={volumeDraftExportDisabled}
                  onClick={() => void handleExportVolumes({ isDraft: true })}
                >
                  {volumeExporting ? <Spinner aria-hidden="true" /> : <Layers />}
                  <span>分册草稿导出</span>
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={volumeFormalExportDisabled}
                onClick={() => void handleExportVolumes()}
              >
                {volumeExporting ? <Spinner aria-hidden="true" /> : <Layers />}
                <span>{volumeExporting ? '正在分册导出...' : '一键分册独立导出'}</span>
              </Button>
            </div>
          </div>

          {volumePlanSaveError && (
            <Alert variant="warning" role="alert">
              <AlertTriangle />
              <AlertDescription className="text-xs">{volumePlanSaveError}</AlertDescription>
            </Alert>
          )}

          {volumeExporting && (() => {
            const pct = Math.min(
              100,
              Math.max(8, Math.round((volumeExportProgress?.progress ?? 0.1) * 100)),
            );
            return (
              <div
                role="status"
                className="flex flex-col gap-2 rounded-md border border-teal-border bg-teal-soft/45 px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2 text-xs font-semibold text-foreground">
                    <Spinner className="size-3.5 shrink-0 text-teal" aria-hidden="true" />
                    <span className="truncate">
                      {volumeExportProgress?.message ||
                        '正在按当前分册方案逐册生成独立封面、目录与页码，并打包 ZIP 压缩包...'}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant="teal" size="sm" className="tabular-nums">
                      {pct}%
                    </Badge>
                    {typeof volumeExportProgress?.elapsedSeconds === 'number' &&
                      volumeExportProgress.elapsedSeconds > 0 && (
                        <span className="text-2xs text-muted-foreground tabular-nums">
                          已耗时 {Math.round(volumeExportProgress.elapsedSeconds)}s
                        </span>
                      )}
                    {volumeExportProgress?.taskId && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        onClick={() =>
                          void handleCancelExportPageTask(
                            volumeExportProgress.taskId,
                            'volume_export',
                          )
                        }
                        className="h-6 px-2 text-2xs"
                      >
                        取消
                      </Button>
                    )}
                  </div>
                </div>
                <Progress value={pct} className="h-1.5" />
              </div>
            );
          })()}

          {volumeExportError && (
            <Alert variant="danger" role="alert">
              <AlertTriangle />
              <AlertDescription>{volumeExportError}</AlertDescription>
            </Alert>
          )}

          {volumeExportResult &&
            volumeExportResult.project_id === selectedProjectId &&
            !volumeExporting && (() => {
              const isPartialVolumeExport = isVolumeExportPartial(volumeExportResult);
              const volumeMissingItems = Array.isArray(volumeExportResult.missing_items)
                ? volumeExportResult.missing_items
                : [];
              const volumeWarnings = Array.isArray(volumeExportResult.warnings)
                ? volumeExportResult.warnings
                : [];
              return (
              <div className="flex flex-col gap-2.5 rounded-md border bg-card p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                    {isPartialVolumeExport ? (
                      <AlertTriangle className="size-4 text-warning" />
                    ) : (
                      <CheckCircle2 className="size-4 text-success" />
                    )}
                    <span>
                      {isPartialVolumeExport
                        ? `分册部分完成：已生成 ${volumeExportResult.volumes.length} 个分册，但存在格式缺件（模板：${volumeExportResult.template}）`
                        : `已全部完成：拆分为 ${volumeExportResult.volumes.length} 个独立分册（模板：${volumeExportResult.template}）`}
                    </span>
                    {isPartialVolumeExport && (
                      <Badge variant="warning" size="sm">部分完成 · 缺少 PDF</Badge>
                    )}
                    {volumeExportResult.is_draft && (
                      <Badge variant="warning" size="sm">草稿版本</Badge>
                    )}
                    {volumeExportResult.export_id && (
                      <Badge variant="neutral" size="sm" title="独立导出批次ID，新导出不会覆盖该批次文件">
                        批次 {volumeExportResult.export_id}
                      </Badge>
                    )}
                  </div>
                  {(volumeExportResult.download_url || volumeExportResult.zip_path) && (
                    <Button
                      variant="primary"
                      size="sm"
                      type="button"
                      disabled={volumeDownloadingKey !== null}
                      onClick={() =>
                        void handleDownloadVolumeFile(
                          'zip',
                          volumeExportResult.zip_path,
                          volumeExportResult.zip_filename || '分册标书包.zip',
                          'application/zip',
                          volumeExportResult.download_url,
                        )
                      }
                    >
                      {volumeDownloadingKey === 'zip' ? (
                        <Spinner aria-hidden="true" />
                      ) : (
                        <Archive />
                      )}
                      <span>
                        {volumeDownloadingKey === 'zip'
                          ? '正在下载总包...'
                          : isPartialVolumeExport
                            ? '下载当前分册包 (.zip · 含缺件)'
                            : '下载全部分册 (.zip)'}
                      </span>
                    </Button>
                  )}
                </div>

                {(isPartialVolumeExport || volumeMissingItems.length > 0 || volumeWarnings.length > 0) && (
                  <Alert variant="warning" layout="stacked" role="alert" className="gap-1.5 px-3 py-2.5">
                    <AlertHeader>
                      <AlertTitle className="text-xs">
                        <AlertTriangle className="size-3.5" />
                        <span>
                          {volumeMissingItems.length > 0
                            ? `部分分册 PDF 转换失败（共缺 ${volumeMissingItems.length} 项，请核对失败原因后重试）`
                            : '分册导出存在告警，请核对下方明细'}
                        </span>
                      </AlertTitle>
                    </AlertHeader>
                    <div className="flex flex-col gap-1 text-xs">
                      {volumeMissingItems.map((mi, idx) => (
                        <div key={`${mi.volume_index}-${mi.format}-${idx}`}>
                          · 第 {String(mi.volume_index).padStart(2, '0')} 册「<strong>{mi.volume_title}</strong>」缺少{' '}
                          <strong>{String(mi.format || 'pdf').toUpperCase()}</strong>：{mi.reason}
                        </div>
                      ))}
                      {volumeMissingItems.length === 0 && volumeWarnings.map((w, idx) => (
                        <div key={`warn-${idx}`}>· {w}</div>
                      ))}
                    </div>
                  </Alert>
                )}

                {volumeExportResult.volumes.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {volumeExportResult.volumes.map((vol) => {
                      const volKeyId = vol.chapter_id || vol.title || String(vol.volume_index);
                      const docxKey = `vol-docx-${vol.volume_index}-${volKeyId}`;
                      const pdfKey = `vol-pdf-${vol.volume_index}-${volKeyId}`;
                      const actualFmts = Array.isArray(vol.actual_formats) && vol.actual_formats.length > 0
                        ? vol.actual_formats
                        : vol.pdf_path
                          ? ['docx', 'pdf']
                          : ['docx'];
                      const pdfFailed =
                        vol.pdf_status === 'failed' ||
                        (Array.isArray(vol.missing_formats) && vol.missing_formats.includes('pdf'));
                      const mergedTitles = Array.isArray(vol.chapter_titles)
                        ? vol.chapter_titles.filter((t) => typeof t === 'string' && t.trim().length > 0)
                        : [];
                      const mergedCount =
                        typeof vol.chapter_count === 'number' && vol.chapter_count > 0
                          ? vol.chapter_count
                          : mergedTitles.length > 0
                            ? mergedTitles.length
                            : Array.isArray(vol.chapter_ids) && vol.chapter_ids.length > 0
                              ? vol.chapter_ids.length
                              : 0;
                      return (
                        <div
                          key={`${vol.volume_index}-${volKeyId}`}
                          className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border bg-muted/40 px-3 py-2.5"
                        >
                          <div className="flex min-w-0 flex-[1_1_220px] flex-col gap-1.5">
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              <Badge variant="teal" size="sm" className="tabular-nums">
                                第 {String(vol.volume_index).padStart(2, '0')} 册
                              </Badge>
                              <span className="font-semibold text-sm text-foreground">
                                {vol.title}
                              </span>
                              {mergedCount > 0 && (
                                <Badge variant={mergedCount > 1 ? 'primary' : 'neutral'} size="sm" className="tabular-nums">
                                  {mergedCount > 1 ? `合并 ${mergedCount} 章` : '含 1 章'}
                                </Badge>
                              )}
                              {actualFmts.map((fmt) => (
                                <Badge key={fmt} variant="neutral" size="sm">
                                  {fmt.toUpperCase()}
                                </Badge>
                              ))}
                              {pdfFailed && (
                                <Badge variant="danger" size="sm">
                                  缺少 PDF
                                </Badge>
                              )}
                              <span
                                className="truncate text-xs text-muted-foreground"
                                title={vol.filename}
                              >
                                {vol.filename}
                              </span>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                · {vol.sub_section_count} 个子节 · {vol.word_count.toLocaleString()} 字
                              </span>
                            </div>
                            {mergedTitles.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <span className="shrink-0">
                                  {mergedCount > 1 ? `合并章节（${mergedCount}）：` : '对应章节：'}
                                </span>
                                {mergedTitles.map((chapterTitle, titleIdx) => (
                                  <Badge
                                    key={`${vol.volume_index}-merged-${titleIdx}`}
                                    variant="neutral"
                                    size="sm"
                                    className="max-w-60 font-normal"
                                  >
                                    <span className="truncate" title={chapterTitle}>
                                      {chapterTitle}
                                    </span>
                                  </Badge>
                                ))}
                              </div>
                            )}
                            {pdfFailed && vol.pdf_error && (
                              <div className="text-xs text-destructive">
                                PDF 转换失败原因：{vol.pdf_error}
                              </div>
                            )}
                          </div>
                          <div className="flex shrink-0 flex-nowrap items-center gap-1.5">
                            <Button
                              variant="secondary"
                              size="sm"
                              type="button"
                              disabled={volumeDownloadingKey !== null}
                              onClick={() =>
                                void handleDownloadVolumeFile(
                                  docxKey,
                                  vol.docx_path,
                                  vol.filename || `${vol.title}.docx`,
                                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                                  vol.docx_download_url,
                                )
                              }
                            >
                              {volumeDownloadingKey === docxKey ? (
                                <Spinner aria-hidden="true" />
                              ) : (
                                <Download />
                              )}
                              <span>
                                {volumeDownloadingKey === docxKey ? '下载中...' : '下载 .docx'}
                              </span>
                            </Button>
                            {(vol.pdf_download_url || vol.pdf_path) && (
                              <Button
                                variant="soft"
                                size="sm"
                                type="button"
                                disabled={volumeDownloadingKey !== null}
                                onClick={() =>
                                  void handleDownloadVolumeFile(
                                    pdfKey,
                                    vol.pdf_path || '',
                                    vol.pdf_filename || (vol.filename || `${vol.title}.docx`).replace(/\.docx$/i, '.pdf'),
                                    'application/pdf',
                                    vol.pdf_download_url,
                                  )
                                }
                              >
                                {volumeDownloadingKey === pdfKey ? (
                                  <Spinner aria-hidden="true" />
                                ) : (
                                  <FileText />
                                )}
                                <span>
                                  {volumeDownloadingKey === pdfKey ? '下载中...' : '下载 .pdf'}
                                </span>
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              );
            })()}
        </div>

        {/* 合规审查入口底栏：上方已有门禁提醒或审查已通过提示时不再重复 */}
        {!needsRiskConfirm && !(selfcheckGate.loaded && selfcheckGate.canSubmit === true) && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 border-t border-dashed border-t-border pt-3"
          >
            <div className="flex min-w-0 flex-[1_1_240px] items-center gap-2 text-xs text-muted-foreground">
              <ShieldCheck className="size-4 shrink-0 text-warning" />
              <span>建议导出前先做合规审查（全面体检），存在高风险项时导出前需人工确认</span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => {
                if (selectedProjectId) {
                  setCurrentProject(selectedProjectId);
                  navigate(`/check?mode=project&projectId=${encodeURIComponent(selectedProjectId)}`);
                } else {
                  navigate('/check?mode=project');
                }
              }}
              className="shrink-0 text-primary hover:not-disabled:text-primary"
            >
              <span>前往合规审查</span>
              <ArrowRight />
            </Button>
          </div>
        )}
      </section>
      </Card>
    </PageContainer>
  );
}
