import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck, AlertTriangle, CheckCircle2, XCircle, Download, Upload, FolderOpen, ChevronDown, ChevronRight, Search, ArrowLeftRight, Info, X, ArrowRight, RefreshCw, ClipboardCheck, Lock, Trash2, Eye, Edit3 } from 'lucide-react';
import api, { checkApi, generateApi, tasksApi, getApiErrorMessage, summarizeErrorText, type BackgroundTaskResponse } from '../services/api';
import { useAppStore } from '../stores/appStore';
import { useTaskStore } from '../stores/taskStore';
import { getProjectWorkflowState } from '../utils/workflow';
import PageHelpGuide from '../components/common/PageHelpGuide';
import Tooltip from '../components/common/Tooltip';
import { useResponsive } from '../hooks/useResponsive';
import { Alert, AlertAction, AlertClose, AlertDescription, AlertHeader, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemTitle } from '@/components/ui/item';
import KpiCard from '@/components/common/KpiCard';
import PageContainer from '@/components/common/PageContainer';
import PageHeader from '@/components/common/PageHeader';
import SectionHeader from '@/components/common/SectionHeader';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { TabsCount } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { toneBorder, toneBorderL, toneSoftBg, toneSolidBg, toneText, toneTextStrong, type Tone } from '@/lib/tone';
import { cn } from '@/lib/utils';

export type CheckType = 'fullCheck' | 'compliance' | 'disqualification' | 'qualification' | 'pricing' | 'fitScore' | 'selfcheck' | 'deposit' | 'signature' | 'validity' | 'consistency' | 'duplicate' | 'mandatoryReq' | 'docIntegrity' | 'aiTextCheck' | 'riskScore' | 'crossCheck' | 'sampleReport' | 'jointBid' | 'ebidSubmit' | 'pricingLogic';
type CheckMode = 'project' | 'upload';

export const TARGETABLE_RECHECK_CHECKS: CheckType[] = [
  'compliance',
  'disqualification',
  'qualification',
  'pricing',
  'fitScore',
  'deposit',
  'signature',
  'validity',
  'consistency',
  'duplicate',
  'mandatoryReq',
  'docIntegrity',
  'aiTextCheck',
  'crossCheck',
  'pricingLogic',
];

const AGGREGATE_ONLY_CHECK_TYPES = new Set<CheckType>(['fullCheck', 'selfcheck', 'riskScore']);

export interface RevisionDiffItem {
  fingerprint?: string;
  check_type: string;
  route_key?: string;
  check_label?: string;
  item_id?: string | null;
  title: string;
  severity?: string;
  detail?: string;
  suggestion?: string;
}

export interface RevisionCheckDetail {
  check_type: string;
  route_key?: string;
  label?: string;
  transition: string;
  previous_evaluation_status?: string;
  current_evaluation_status?: string;
  previous_risk_level?: string;
  current_risk_level?: string;
  previous_issue_count?: number;
  current_issue_count?: number;
  resolved_items?: RevisionDiffItem[];
  persisting_items?: RevisionDiffItem[];
  new_items?: RevisionDiffItem[];
}

export interface RevisionComparison {
  has_previous: boolean;
  scope?: string;
  comparison_mode?: string;
  from_version?: string | null;
  to_version?: string | null;
  previous_round?: Record<string, unknown> | null;
  current_round?: Record<string, unknown> | null;
  compared_checks: string[];
  resolved_checks: string[];
  persisting_checks: string[];
  regressed_checks: string[];
  newly_evaluated_checks: string[];
  unchanged_passed_checks: string[];
  not_rechecked_checks: string[];
  unverified_previous_problem_checks: string[];
  counts: {
    resolved_checks: number;
    persisting_checks: number;
    regressed_checks: number;
    newly_evaluated_checks: number;
    unchanged_passed_checks: number;
    not_rechecked_checks: number;
    resolved_items: number;
    persisting_items: number;
    new_items: number;
    remaining_items: number;
    unverified_previous_items: number;
  };
  resolved_items: RevisionDiffItem[];
  persisting_items: RevisionDiffItem[];
  new_items: RevisionDiffItem[];
  remaining_items: RevisionDiffItem[];
  unverified_previous_items: RevisionDiffItem[];
  check_details: RevisionCheckDetail[];
  summary_text: string;
}

export interface UploadCheckRound {
  roundNo: number;
  createdAt: string;
  scope: 'full_check' | 'targeted_recheck' | 'single_check';
  checkType: CheckType;
  checkTypes: CheckType[];
  bidFilename: string | null;
  tenderFilename: string | null;
  tenderReused?: boolean;
  results: Record<string, unknown>;
  comparison: RevisionComparison | null;
  problemChecks: CheckType[];
}

interface BidSourceSnapshot {
  source: 'upload' | 'chapters';
  document_id?: string | null;
  filename?: string | null;
  content_sha256?: string;
  version?: string;
  selection_version?: number;
  text_length?: number;
  explicit?: boolean;
  updated_at?: string;
}

interface BidSourceAvailableUpload {
  document_id: string;
  filename: string;
  file_size?: number | null;
  text_length: number;
  content_sha256: string;
  version: string;
  created_at?: string | null;
}

interface BidSourceStatusResponse {
  project_id: string;
  status: 'valid' | 'invalid' | 'ambiguous' | 'empty';
  code?: string | null;
  error?: string | null;
  selected?: BidSourceSnapshot | null;
  effective?: BidSourceSnapshot | null;
  auto_detected?: boolean;
  available: {
    chapters: {
      available: boolean;
      chapter_count: number;
      non_empty_count: number;
      text_length: number;
      content_sha256?: string | null;
      version?: string | null;
      updated_at?: string | null;
    };
    uploads: BidSourceAvailableUpload[];
  };
}

const fetchProjectBidSource = (projectId: string) =>
  api.get<BidSourceStatusResponse>(`/check/bid-source/${encodeURIComponent(projectId)}`);

const updateProjectBidSource = (
  projectId: string,
  payload: { source: 'upload' | 'chapters'; document_id?: string | null },
) =>
  api.put<BidSourceStatusResponse & { success?: boolean; bid_source?: BidSourceSnapshot }>(
    `/check/bid-source/${encodeURIComponent(projectId)}`,
    payload,
  );

const uploadRecheckSessionApi = (
  sessionId: string,
  bidFile: File,
  options: {
    tenderFile?: File | null;
    checkTypes?: CheckType[];
    mode?: 'auto' | 'targeted' | 'full';
    asyncMode?: boolean;
  },
) => {
  const formData = new FormData();
  formData.append('bid_file', bidFile);
  if (options.tenderFile) {
    formData.append('tender_file', options.tenderFile);
  }
  formData.append('mode', options.mode || 'auto');
  if (options.mode === 'full') {
    formData.append('check_types', 'fullCheck');
  } else if (options.checkTypes && options.checkTypes.length > 0) {
    formData.append('check_types', JSON.stringify(options.checkTypes));
  }
  return api.post<Record<string, unknown>>(
    `/check/upload-recheck/${encodeURIComponent(sessionId)}`,
    formData,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000,
      params: options.asyncMode ? { async_mode: true } : undefined,
    },
  );
};

const fetchProjectCheckCompareApi = (projectId: string) =>
  api.get<Record<string, unknown>>(`/check/${encodeURIComponent(projectId)}/compare`);

function extractBidSourceSnapshot(raw: unknown): BidSourceSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const candidates: unknown[] = [
    rec.bid_source,
    (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data))
      ? (rec.data as Record<string, unknown>).bid_source
      : null,
    (rec.summary && typeof rec.summary === 'object' && !Array.isArray(rec.summary))
      ? (rec.summary as Record<string, unknown>).bid_source
      : null,
  ];
  for (const cand of candidates) {
    if (cand && typeof cand === 'object' && !Array.isArray(cand)) {
      const obj = cand as Record<string, unknown>;
      if (obj.source === 'upload' || obj.source === 'chapters') {
        return obj as unknown as BidSourceSnapshot;
      }
    }
  }
  return null;
}

const CHECK_MODE_STORAGE_KEY = 'bidmaster:check_mode';

function readStoredCheckMode(): CheckMode | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(CHECK_MODE_STORAGE_KEY);
    return raw === 'project' || raw === 'upload' ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredCheckMode(mode: CheckMode): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CHECK_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // 忽略存储限制
  }
}

const REPORT_TYPE_LABELS: Record<string, string> = {
  full_check: '全面体检',
  fullCheck: '全面体检',
  upload_full_check: '全面体检',
  compliance: '合规性检查',
  disqualification: '废标项检查',
  qualification: '资质核查',
  pricing: '报价核查',
  fit_score: '贴合度评分',
  fitScore: '贴合度评分',
  selfcheck: '废标自查清单',
  deposit: '保证金核查',
  signature: '签章核查',
  validity: '有效期核查',
  consistency: '一致性校验',
  duplicate: '标书查重',
  mandatory: '★▲参数对照',
  mandatoryReq: '★▲参数对照',
  doc_integrity: '文件完整性',
  docIntegrity: '文件完整性',
  ai_text: '文本质量检查',
  aiTextCheck: '文本质量检查',
  risk_score: '综合风险评分',
  riskScore: '综合风险评分',
  cross_check: '评分项交叉比对',
  crossCheck: '评分项交叉比对',
  sample_report: '样品与检测报告',
  sampleReport: '样品与检测报告',
  joint_bid: '联合投标协议',
  jointBid: '联合投标协议',
  ebid_submit: '电子投标提交',
  ebidSubmit: '电子投标提交',
  pricing_logic: '报价逻辑闭环',
  pricingLogic: '报价逻辑闭环',
  format: '版式格式检查',
};

const BACKEND_TYPE_TO_CHECK_TYPE: Record<string, CheckType> = {
  full_check: 'fullCheck',
  fullCheck: 'fullCheck',
  upload_full_check: 'fullCheck',
  compliance: 'compliance',
  disqualification: 'disqualification',
  qualification: 'qualification',
  pricing: 'pricing',
  fit_score: 'fitScore',
  fitScore: 'fitScore',
  selfcheck: 'selfcheck',
  deposit: 'deposit',
  signature: 'signature',
  validity: 'validity',
  consistency: 'consistency',
  duplicate: 'duplicate',
  mandatory: 'mandatoryReq',
  mandatoryReq: 'mandatoryReq',
  doc_integrity: 'docIntegrity',
  docIntegrity: 'docIntegrity',
  ai_text: 'aiTextCheck',
  aiTextCheck: 'aiTextCheck',
  risk_score: 'riskScore',
  riskScore: 'riskScore',
  cross_check: 'crossCheck',
  crossCheck: 'crossCheck',
  sample_report: 'sampleReport',
  sampleReport: 'sampleReport',
  joint_bid: 'jointBid',
  jointBid: 'jointBid',
  ebid_submit: 'ebidSubmit',
  ebidSubmit: 'ebidSubmit',
  pricing_logic: 'pricingLogic',
  pricingLogic: 'pricingLogic',
};

function getReportTypeLabel(rawType?: string | null): string {
  const key = String(rawType || '').trim();
  if (!key) return '检查报告';
  return REPORT_TYPE_LABELS[key] || REPORT_TYPE_LABELS[key.toLowerCase()] || key;
}

function mapBackendReportTypeToCheckType(rawType?: string | null): CheckType {
  const key = String(rawType || '').trim();
  if (!key) return 'compliance';
  return BACKEND_TYPE_TO_CHECK_TYPE[key] || BACKEND_TYPE_TO_CHECK_TYPE[key.toLowerCase()] || 'compliance';
}

function toProgressPct(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(100, Math.round(n <= 1 ? n * 100 : n));
}

function resolveCheckTypeFromTask(
  task: { task_type?: string; meta?: Record<string, any> } | null | undefined,
): CheckType {
  if (!task) return 'fullCheck';
  if (task.task_type === 'selfcheck_rerun') return 'selfcheck';
  if (
    task.task_type === 'full_check' ||
    task.task_type === 'upload_full_check' ||
    task.task_type === 'upload_recheck'
  ) {
    return 'fullCheck';
  }
  const metaType = task.meta?.check_type;
  if (typeof metaType === 'string' && metaType.trim()) {
    if (metaType === 'targeted_recheck') return 'fullCheck';
    return mapBackendReportTypeToCheckType(metaType);
  }
  return 'fullCheck';
}

function resolveTaskTitle(
  task: { task_type?: string; meta?: Record<string, any> } | null | undefined,
  fallbackCheckType: CheckType,
): string {
  if (typeof task?.meta?.label === 'string' && task.meta.label.trim()) {
    return task.meta.label.trim();
  }
  if (task?.task_type === 'selfcheck_rerun') return '废标自查补跑';
  if (task?.task_type === 'upload_recheck') return '修改稿复检';
  return getReportTypeLabel(fallbackCheckType);
}

function normalizeReportDetailToResults(
  detail: Record<string, unknown>,
  checkType: CheckType,
): Record<string, unknown> {
  const rawResults =
    detail.results && typeof detail.results === 'object' && !Array.isArray(detail.results)
      ? (detail.results as Record<string, unknown>)
      : detail.data && typeof detail.data === 'object' && !Array.isArray(detail.data)
        ? (detail.data as Record<string, unknown>)
        : detail;
  if (
    checkType === 'fullCheck' &&
    'data' in rawResults &&
    rawResults.data &&
    typeof rawResults.data === 'object' &&
    !Array.isArray(rawResults.data)
  ) {
    return rawResults;
  }
  return {
    success: true,
    data: rawResults,
  };
}

interface ReportMetaBanner {
  reportId?: string;
  typeLabel?: string;
  createdAt?: string | null;
  source?: 'latest_report' | 'history_click' | 'task_recovery' | 'live';
}

interface CheckPageSnapshot {
  results?: Record<string, unknown> | null;
  resultCheckType?: CheckType;
  activeCheck?: CheckType;
  bidFileName?: string | null;
  tenderFileName?: string | null;
  singleCheckLoading?: boolean;
  singleCheckLabel?: string;
  singleCheckStartedAt?: number;
  reportMeta?: ReportMetaBanner | null;
  error?: string | null;
  bgCompletedAt?: number;
  uploadSessionId?: string | null;
  uploadSessionTenderName?: string | null;
  uploadHasTender?: boolean;
  uploadRounds?: UploadCheckRound[];
  activeUploadRoundNo?: number | null;
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x || '').trim()).filter(Boolean);
}

function toDiffItemArray(raw: unknown): RevisionDiffItem[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object' && !Array.isArray(x)))
    .map((item) => ({
      fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint : undefined,
      check_type: String(item.check_type || '').trim(),
      route_key: typeof item.route_key === 'string' ? item.route_key : undefined,
      check_label: typeof item.check_label === 'string' ? item.check_label : undefined,
      item_id: typeof item.item_id === 'string' ? item.item_id : null,
      title: String(item.title || '').trim() || '未命名问题项',
      severity: typeof item.severity === 'string' ? item.severity : undefined,
      detail: typeof item.detail === 'string' ? item.detail : undefined,
      suggestion: typeof item.suggestion === 'string' ? item.suggestion : undefined,
    }));
}

export function buildComparisonSummaryBannerText(comparison: RevisionComparison): string {
  const resolved = comparison.counts?.resolved_checks ?? comparison.resolved_checks.length;
  const persisting = comparison.counts?.persisting_checks ?? comparison.persisting_checks.length;
  const regressed = comparison.counts?.regressed_checks ?? comparison.regressed_checks.length;
  return `已消缺 ${resolved} 项 · 待继续优化 ${persisting} 项 · 新增风险 ${regressed} 项`;
}

export function normalizeRevisionComparison(raw: unknown): RevisionComparison | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const candidate =
    rec.comparison && typeof rec.comparison === 'object' && !Array.isArray(rec.comparison)
      ? (rec.comparison as Record<string, unknown>)
      : rec.previous_round_diff && typeof rec.previous_round_diff === 'object' && !Array.isArray(rec.previous_round_diff)
        ? (rec.previous_round_diff as Record<string, unknown>)
        : rec;

  if (candidate.has_previous !== true) return null;

  const resolvedChecks = toStringArray(candidate.resolved_checks);
  const persistingChecks = toStringArray(candidate.persisting_checks);
  const regressedChecks = toStringArray(candidate.regressed_checks);
  const newlyEvaluatedChecks = toStringArray(candidate.newly_evaluated_checks);
  const unchangedPassedChecks = toStringArray(candidate.unchanged_passed_checks);
  const notRecheckedChecks = toStringArray(candidate.not_rechecked_checks);
  const unverifiedPrevProblemChecks = toStringArray(candidate.unverified_previous_problem_checks);
  const comparedChecks = toStringArray(candidate.compared_checks);

  const resolvedItems = toDiffItemArray(candidate.resolved_items);
  const persistingItems = toDiffItemArray(candidate.persisting_items);
  const newItems = toDiffItemArray(candidate.new_items);
  const remainingItems =
    Array.isArray(candidate.remaining_items)
      ? toDiffItemArray(candidate.remaining_items)
      : [...persistingItems, ...newItems];
  const unverifiedPrevItems = toDiffItemArray(candidate.unverified_previous_items);

  const rawCounts =
    candidate.counts && typeof candidate.counts === 'object' && !Array.isArray(candidate.counts)
      ? (candidate.counts as Record<string, unknown>)
      : {};

  const counts = {
    resolved_checks: Number(rawCounts.resolved_checks ?? resolvedChecks.length) || 0,
    persisting_checks: Number(rawCounts.persisting_checks ?? persistingChecks.length) || 0,
    regressed_checks: Number(rawCounts.regressed_checks ?? regressedChecks.length) || 0,
    newly_evaluated_checks: Number(rawCounts.newly_evaluated_checks ?? newlyEvaluatedChecks.length) || 0,
    unchanged_passed_checks: Number(rawCounts.unchanged_passed_checks ?? unchangedPassedChecks.length) || 0,
    not_rechecked_checks: Number(rawCounts.not_rechecked_checks ?? notRecheckedChecks.length) || 0,
    resolved_items: Number(rawCounts.resolved_items ?? resolvedItems.length) || 0,
    persisting_items: Number(rawCounts.persisting_items ?? persistingItems.length) || 0,
    new_items: Number(rawCounts.new_items ?? newItems.length) || 0,
    remaining_items: Number(rawCounts.remaining_items ?? remainingItems.length) || 0,
    unverified_previous_items: Number(rawCounts.unverified_previous_items ?? unverifiedPrevItems.length) || 0,
  };

  const checkDetails: RevisionCheckDetail[] = Array.isArray(candidate.check_details)
    ? candidate.check_details
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && !Array.isArray(d)))
        .map((d) => ({
          check_type: String(d.check_type || '').trim(),
          route_key: typeof d.route_key === 'string' ? d.route_key : undefined,
          label: typeof d.label === 'string' ? d.label : undefined,
          transition: String(d.transition || '').trim(),
          previous_evaluation_status: typeof d.previous_evaluation_status === 'string' ? d.previous_evaluation_status : undefined,
          current_evaluation_status: typeof d.current_evaluation_status === 'string' ? d.current_evaluation_status : undefined,
          previous_risk_level: typeof d.previous_risk_level === 'string' ? d.previous_risk_level : undefined,
          current_risk_level: typeof d.current_risk_level === 'string' ? d.current_risk_level : undefined,
          previous_issue_count: typeof d.previous_issue_count === 'number' ? d.previous_issue_count : undefined,
          current_issue_count: typeof d.current_issue_count === 'number' ? d.current_issue_count : undefined,
          resolved_items: toDiffItemArray(d.resolved_items),
          persisting_items: toDiffItemArray(d.persisting_items),
          new_items: toDiffItemArray(d.new_items),
        }))
    : [];

  const normalized: RevisionComparison = {
    has_previous: true,
    scope: typeof candidate.scope === 'string' ? candidate.scope : typeof rec.scope === 'string' ? rec.scope : undefined,
    comparison_mode:
      typeof candidate.comparison_mode === 'string'
        ? candidate.comparison_mode
        : typeof rec.comparison_mode === 'string'
          ? rec.comparison_mode
          : undefined,
    from_version:
      typeof candidate.from_version === 'string'
        ? candidate.from_version
        : typeof rec.from_version === 'string'
          ? rec.from_version
          : null,
    to_version:
      typeof candidate.to_version === 'string'
        ? candidate.to_version
        : typeof rec.to_version === 'string'
          ? rec.to_version
          : null,
    previous_round:
      candidate.previous_round && typeof candidate.previous_round === 'object' && !Array.isArray(candidate.previous_round)
        ? (candidate.previous_round as Record<string, unknown>)
        : null,
    current_round:
      candidate.current_round && typeof candidate.current_round === 'object' && !Array.isArray(candidate.current_round)
        ? (candidate.current_round as Record<string, unknown>)
        : null,
    compared_checks: comparedChecks,
    resolved_checks: resolvedChecks,
    persisting_checks: persistingChecks,
    regressed_checks: regressedChecks,
    newly_evaluated_checks: newlyEvaluatedChecks,
    unchanged_passed_checks: unchangedPassedChecks,
    not_rechecked_checks: notRecheckedChecks,
    unverified_previous_problem_checks: unverifiedPrevProblemChecks,
    counts,
    resolved_items: resolvedItems,
    persisting_items: persistingItems,
    new_items: newItems,
    remaining_items: remainingItems,
    unverified_previous_items: unverifiedPrevItems,
    check_details: checkDetails,
    summary_text: '',
  };
  normalized.summary_text =
    typeof candidate.summary_text === 'string' && candidate.summary_text.trim()
      ? candidate.summary_text.trim()
      : buildComparisonSummaryBannerText(normalized);
  return normalized;
}

function toTargetableCheckType(rawKey: string): CheckType | null {
  const key = String(rawKey || '').trim();
  if (!key) return null;
  const mapped = BACKEND_TYPE_TO_CHECK_TYPE[key] || BACKEND_TYPE_TO_CHECK_TYPE[key.toLowerCase()];
  if (!mapped || AGGREGATE_ONLY_CHECK_TYPES.has(mapped)) return null;
  return mapped;
}

export function extractProblemCheckTypes(
  raw: unknown,
  resultCheckType?: CheckType,
): CheckType[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rec = raw as Record<string, unknown>;
  const out: CheckType[] = [];
  const pushUnique = (ct: CheckType | null) => {
    if (ct && !out.includes(ct)) out.push(ct);
  };

  // 1) 若后端已直接给出 problem_checks 列表，优先归一化采纳
  if (Array.isArray(rec.problem_checks)) {
    for (const item of rec.problem_checks) {
      pushUnique(toTargetableCheckType(String(item || '')));
    }
    if (out.length > 0 || rec.problem_checks.length === 0) {
      // 若后端明确提供 problem_checks（包括空数组且当前为完整多子项结构），仍校验是否存在本地识别到的异常
      if (out.length > 0) return out;
    }
  }

  const isEntryProblem = (entryKey: string, rawEntry: Record<string, unknown>): boolean => {
    if (isSkippedMissingTenderEntry(rawEntry)) return false;
    if (rawEntry.success === false) return true;
    const inner =
      rawEntry.data && typeof rawEntry.data === 'object' && !Array.isArray(rawEntry.data)
        ? (rawEntry.data as Record<string, unknown>)
        : rawEntry;
    const evalSt = (strVal(rawEntry, 'evaluation_status') || strVal(inner, 'evaluation_status')).toLowerCase();
    const riskLvl = (strVal(rawEntry, 'risk_level') || strVal(inner, 'risk_level', 'overall_risk')).toLowerCase();
    if (evalSt === 'not_applicable' || riskLvl === 'not_applicable') return false;
    if (
      evalSt === 'unevaluated' ||
      inner.execution_failed === true ||
      riskLvl === 'high' ||
      riskLvl === 'critical' ||
      riskLvl === 'medium' ||
      riskLvl === 'unrated' ||
      riskLvl === 'unknown' ||
      inner.has_critical_issues === true ||
      inner.disqualification_risk === true ||
      inner.veto === true
    ) {
      return true;
    }
    const norm = normalizeCompareRows(inner, entryKey);
    if (norm.mode === 'compare') {
      return norm.rows.some((r) => r.bucket === 'fail' || r.bucket === 'partial');
    }
    if (norm.mode === 'consistency') {
      return norm.consistencyRows.some((c) => {
        const st = strVal(c, 'status').toLowerCase();
        return st === 'inconsistent' || st === 'warning';
      });
    }
    return false;
  };

  // 2) 多子项结构（fullCheck / targeted_recheck）
  const isMultiCheck =
    resultCheckType === 'fullCheck' ||
    rec.scope === 'full_check' ||
    rec.scope === 'targeted_recheck';
  if (isMultiCheck && rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
    for (const [k, v] of Object.entries(rec.data as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      if (isEntryProblem(k, v as Record<string, unknown>)) {
        pushUnique(toTargetableCheckType(k));
      }
    }
    return out;
  }

  // 3) 单项审查结构
  if (resultCheckType && !AGGREGATE_ONLY_CHECK_TYPES.has(resultCheckType)) {
    if (isEntryProblem(resultCheckType, rec)) {
      pushUnique(resultCheckType);
    }
  }
  return out;
}

export function appendUploadRoundRecord(
  rounds: UploadCheckRound[],
  nextRound: UploadCheckRound,
  maxRounds = 20,
): UploadCheckRound[] {
  const filtered = rounds.filter((r) => r.roundNo !== nextRound.roundNo);
  const merged = [...filtered, nextRound].sort((a, b) => a.roundNo - b.roundNo);
  return merged.length > maxRounds ? merged.slice(merged.length - maxRounds) : merged;
}

export function buildUploadRoundRecordFromResult(
  resultObj: Record<string, unknown>,
  fallback: {
    checkType: CheckType;
    bidFilename?: string | null;
    tenderFilename?: string | null;
    existingRounds: UploadCheckRound[];
  },
): UploadCheckRound {
  const maxExisting = fallback.existingRounds.reduce((m, r) => Math.max(m, r.roundNo), 0);
  const rawRoundNo = Number(resultObj.round_no);
  const roundNo = Number.isInteger(rawRoundNo) && rawRoundNo > 0 ? rawRoundNo : maxExisting + 1;

  const rawScope = String(resultObj.scope || '').trim();
  const scope: UploadCheckRound['scope'] =
    rawScope === 'targeted_recheck'
      ? 'targeted_recheck'
      : rawScope === 'single_check'
        ? 'single_check'
        : fallback.checkType === 'fullCheck'
          ? 'full_check'
          : 'single_check';

  const effectiveCheckType: CheckType =
    scope === 'targeted_recheck' || scope === 'full_check' ? 'fullCheck' : fallback.checkType;

  const rawCheckTypes = Array.isArray(resultObj.check_types)
    ? resultObj.check_types
        .map((x) => toTargetableCheckType(String(x || '')))
        .filter((x): x is CheckType => Boolean(x))
    : [];
  const checkTypes =
    rawCheckTypes.length > 0
      ? rawCheckTypes
      : effectiveCheckType === 'fullCheck' &&
          resultObj.data &&
          typeof resultObj.data === 'object' &&
          !Array.isArray(resultObj.data)
        ? Object.keys(resultObj.data as Record<string, unknown>)
            .map((k) => toTargetableCheckType(k))
            .filter((x): x is CheckType => Boolean(x))
        : !AGGREGATE_ONLY_CHECK_TYPES.has(effectiveCheckType)
          ? [effectiveCheckType]
          : [];

  return {
    roundNo,
    createdAt: new Date().toISOString(),
    scope,
    checkType: effectiveCheckType,
    checkTypes,
    bidFilename:
      typeof resultObj.bid_filename === 'string' && resultObj.bid_filename.trim()
        ? resultObj.bid_filename.trim()
        : fallback.bidFilename ?? null,
    tenderFilename:
      typeof resultObj.tender_filename === 'string' && resultObj.tender_filename.trim()
        ? resultObj.tender_filename.trim()
        : fallback.tenderFilename ?? null,
    tenderReused: resultObj.tender_reused === true,
    results: resultObj,
    comparison: normalizeRevisionComparison(resultObj),
    problemChecks: extractProblemCheckTypes(resultObj, effectiveCheckType),
  };
}

export function resolveDefaultRecheckSelection(round: UploadCheckRound | null): CheckType[] {
  if (!round) return [];
  const out: CheckType[] = [...round.problemChecks];
  if (round.comparison?.unverified_previous_problem_checks?.length) {
    for (const rawKey of round.comparison.unverified_previous_problem_checks) {
      const mapped = toTargetableCheckType(rawKey);
      if (mapped && !out.includes(mapped)) {
        out.push(mapped);
      }
    }
  }
  return out;
}

export function toggleRecheckCheckType(selected: CheckType[], target: CheckType): CheckType[] {
  if (selected.includes(target)) {
    return selected.filter((k) => k !== target);
  }
  return [...selected, target];
}

export interface ProjectChapterRef {
  id: string;
  title: string;
  subsections?: Array<{ sub_node_id: string; title: string }>;
}

export interface CheckItemJumpInput {
  locationClues?: Array<string | undefined | null>;
  titleClue?: string | null;
  suggestion?: string | null;
  gapAnalysis?: string | null;
  requirement?: string | null;
  checkLabel?: string | null;
}

const GENERIC_LOCATION_NOISE_RE = /^(?:-|—|无|未知|未找到|未提供|未提及|全文|整份标书|全标书|投标文件|招标文件|不适用|n\/a)$/i;

export function normalizeCheckChapterTitle(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^#{1,6}\s*/, '')
    .replace(/[《》「」【】\[\]()（）]/g, ' ')
    .replace(/第\s*\d+\s*页|p\.?\s*\d+/gi, ' ')
    .replace(/^第[一二三四五六七八九十百零\d]+[章节篇部分条]\s*/i, '')
    .replace(/^(?:\d+(?:\.\d+)*|[一二三四五六七八九十百零]+)[、.．:：\s-]+/, '')
    .replace(/[\s·•\-—_:：,，。；;]+/g, '')
    .toLowerCase();
}

function splitLocationSegments(raw: string): string[] {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[（(]\s*(?:第\s*\d+\s*页|p\.?\s*\d+)[）)]/gi, '')
    .trim();
  if (!cleaned || GENERIC_LOCATION_NOISE_RE.test(cleaned)) return [];
  const segs = [cleaned];
  for (const part of cleaned.split(/[·/→>—\-｜|、；;，,]/)) {
    const trimmed = part.trim();
    if (trimmed && trimmed !== cleaned && !GENERIC_LOCATION_NOISE_RE.test(trimmed)) {
      segs.push(trimmed);
    }
  }
  return segs;
}

export function matchChapterFromCheckClues(
  clues: Array<string | undefined | null>,
  chapters: ProjectChapterRef[],
): { chapter: ProjectChapterRef | null; subNodeId: string | null; fallbackTitle: string } {
  const cleanClues: string[] = [];
  for (const raw of clues) {
    const s = String(raw || '').trim();
    if (s && !GENERIC_LOCATION_NOISE_RE.test(s) && !cleanClues.includes(s)) {
      cleanClues.push(s);
    }
  }
  const fallbackTitle = cleanClues[0] || '';
  if (chapters.length === 0 || cleanClues.length === 0) {
    return { chapter: null, subNodeId: null, fallbackTitle };
  }

  let bestScore = 0;
  let bestChapter: ProjectChapterRef | null = null;
  let bestSubNodeId: string | null = null;

  const evaluatePair = (seg: string, targetTitle: string, isPrimaryClue: boolean, isSubsection: boolean): number => {
    const segLower = seg.trim().toLowerCase();
    const targetLower = targetTitle.trim().toLowerCase();
    if (!segLower || !targetLower) return 0;
    const bonus = isPrimaryClue ? 12 : 0;
    const subBonus = isSubsection ? 4 : 0;
    if (segLower === targetLower) return 120 + bonus + subBonus;

    const segNorm = normalizeCheckChapterTitle(seg);
    const targetNorm = normalizeCheckChapterTitle(targetTitle);
    if (!segNorm || !targetNorm) return 0;
    if (segNorm === targetNorm) return 105 + bonus + subBonus;
    if (targetNorm.length >= 2 && segNorm.includes(targetNorm)) {
      return 80 + Math.min(20, targetNorm.length * 2) + bonus + subBonus;
    }
    if (segNorm.length >= 2 && targetNorm.includes(segNorm)) {
      return 70 + Math.min(20, segNorm.length * 2) + bonus + subBonus;
    }
    // 关键词片段重叠（至少 2 个汉字以上连续子串命中）
    const tokens = seg
      .split(/[\s、,，。；;：:()（）【】《》「」\-—/·]+/)
      .map((t) => normalizeCheckChapterTitle(t))
      .filter((t) => t.length >= 2);
    let overlap = 0;
    for (const tok of tokens) {
      if (targetNorm.includes(tok)) {
        overlap += Math.min(12, tok.length * 3);
      }
    }
    if (overlap >= 6) {
      return 40 + Math.min(35, overlap) + bonus + subBonus;
    }
    return 0;
  };

  cleanClues.forEach((clue, clueIdx) => {
    const segments = splitLocationSegments(clue);
    const isPrimary = clueIdx === 0;
    for (const seg of segments) {
      for (const ch of chapters) {
        const chScore = evaluatePair(seg, ch.title, isPrimary, false);
        if (chScore > bestScore) {
          bestScore = chScore;
          bestChapter = ch;
          bestSubNodeId = null;
        }
        if (Array.isArray(ch.subsections)) {
          for (const sub of ch.subsections) {
            const subScore = evaluatePair(seg, sub.title, isPrimary, true);
            if (subScore > bestScore) {
              bestScore = subScore;
              bestChapter = ch;
              bestSubNodeId = sub.sub_node_id;
            }
          }
        }
      }
    }
  });

  if (bestScore >= 46 && bestChapter) {
    return { chapter: bestChapter, subNodeId: bestSubNodeId, fallbackTitle };
  }
  return { chapter: null, subNodeId: null, fallbackTitle };
}

export function buildCheckItemJumpRoute(
  input: CheckItemJumpInput,
  chapters: ProjectChapterRef[] = [],
): string {
  const params = new URLSearchParams();
  params.set('tab', 'generate');
  const allClues = [...(input.locationClues || []), input.titleClue, input.requirement];
  const matched = matchChapterFromCheckClues(allClues, chapters);
  if (matched.chapter) {
    params.set('chapterId', matched.chapter.id);
    if (matched.subNodeId) {
      params.set('subNodeId', matched.subNodeId);
    }
  } else if (matched.fallbackTitle) {
    params.set('chapterTitle', matched.fallbackTitle.slice(0, 100));
  }
  params.set('drawer', 'revision');

  const checkPrefix = input.checkLabel ? `【${String(input.checkLabel).trim()}】` : '';
  const reqText = String(input.requirement || '').trim();
  const gapText = String(input.gapAnalysis || '').trim();
  const sugText = String(input.suggestion || '').trim();
  let revisionText = '';
  if (sugText) {
    revisionText = reqText && !sugText.includes(reqText.slice(0, 16))
      ? `${checkPrefix}针对「${reqText.slice(0, 60)}」整改：${sugText}`
      : `${checkPrefix}${sugText}`;
  } else if (gapText) {
    revisionText = reqText
      ? `${checkPrefix}针对「${reqText.slice(0, 60)}」差距进行补充完善：${gapText}`
      : `${checkPrefix}请针对以下差距进行修改完善：${gapText}`;
  } else if (reqText) {
    revisionText = `${checkPrefix}请核查并完善「${reqText.slice(0, 120)}」相关响应内容。`;
  }
  if (revisionText.trim()) {
    params.set('revision', revisionText.trim().slice(0, 500));
  }
  return `/generate?${params.toString()}`;
}

interface CheckOption {
  key: CheckType;
  label: string;
  description: string;
}

const CHECK_TYPE_LABELS: Record<string, string> = {
  // consistency
  duration: '工期一致性',
  amount: '金额一致性',
  personnel: '人员一致性',
  commitment: '承诺一致性',
  company_info: '企业信息一致性',
  // qualification / deposit / signature / validity / pricing / docIntegrity / sampleReport / jointBid / ebid / pricingLogic
  validity: '有效期',
  name_match: '名称一致性',
  company_match: '企业名称一致性',
  three_in_one: '三证合一',
  clarity: '清晰度',
  form: '缴纳形式',
  timing: '到账时间',
  guarantee_period: '保函有效期',
  legal_rep_sign: '法人签字',
  authorization: '授权委托书',
  seal: '公章',
  page_seal: '页面盖章',
  counterfoil: '骑缝章',
  ca_cert: 'CA证书',
  ca_certificate: 'CA证书',
  sealing: '密封要求',
  bid_validity: '投标有效期',
  qualification_expiry: '资质有效期',
  ca_expiry: 'CA有效期',
  price_limit: '最高限价',
  upper_lower_case: '大小写金额',
  arithmetic: '算术验算',
  safe_range: '报价安全区间',
  copies: '正副本份数',
  pagination: '页码连续性',
  contents: '目录对应',
  attachments: '附件清单',
  spelling: '拼写纠错',
  punctuation: '标点规范',
  entity: '实体一致性',
  qualification: '资质核查',
  item_correspondence: '检测项对应',
  agreement_content: '协议内容',
  compliance: '合规性',
  format: '文件格式',
  integrity: '文件完整性',
  completeness: '报价完整性',
  person_day: '人天核验',
  cost_allocation: '费用分摊',
};

const DIMENSION_LABELS: Record<string, string> = {
  // C3 五维综合风控
  disqualification: '废标与资格红线',
  pricing: '报价合规与逻辑',
  consistency: '跨章一致性与查重',
  formality: '签章与形式规范',
  quality: '文本质量与贴合度',
  // 贴合度与旧维度兼容
  content_fit: '内容贴合度',
  technical_targeting: '技术方案针对性',
  scoring_coverage: '评分项覆盖率',
  disqualification_response: '废标条款响应率',
  field_overlap: '字段重叠度风险',
  price: '价格风险',
  metadata: '元数据风险',
  structure: '结构完整性风险',
  text: '文本质量风险',
  rare_sequences: '异常字符序列风险',
};

const FIELD_ZH_LABELS: Record<string, string> = {
  total_requirements: '总要求数',
  compliant: '合规项',
  non_compliant: '不合规项',
  partial: '部分响应',
  total_mandatory: '★▲参数总数',
  fully_responded: '完整响应',
  negative_deviation: '负偏离',
  vague_response: '模糊表述',
  total_items: '总项目数',
  answered: '完整响应',
  missing: '缺失/未响应',
  coverage_rate: '覆盖率',
  total_clauses: '废标条款总数',
  total_checks: '检查项总数',
  passed: '通过项',
  failed: '不通过项',
  warning: '警告项',
  passed_items: '通过数',
  all_passed: '全部通过',
  can_submit: '是否可提交',
  fit_score: '综合贴合度得分',
  composite_score: '综合风险评分',
  overall_score: '综合得分',
  duplicate_score: '重复度评分',
  duplicate_rate: '重复率',
  overall_quality: '整体文本质量',
  total_issues: '发现问题总数',
  method: '检测方式',
  disqualification_risk: '废标风险',
  cma_valid: 'CMA资质有效',
  cnas_valid: 'CNAS认可有效',
  is_consortium_bid: '是否联合体投标',
  allowed_by_tender: '招标允许联合体',
  lead_member: '联合体牵头方',
  member_count: '成员数量',
  missing_signatures: '缺失签章成员',
  format_compliant: '格式合规',
  ca_valid: 'CA证书有效',
  seal_complete: '电子签章完整',
  file_integrity: '文件完整无损',
  missing_files: '缺失文件列表',
  total_price: '投标总价',
  price_breakdown_consistent: '总分表汇总一致',
  person_day_verified: '人天单价核验通过',
  cost_allocation_reasonable: '费用分摊合理',
  arithmetic_errors: '算术错误数',
  highest_risk: '最高风险维度',
  lowest_risk: '最低风险维度',
  critical_dimensions: '重点整改维度',
  sequence_matcher: '段落文字相似度',
  jaccard: '词汇重合度',
  ngram_overlap: '短语重复率',
  generic_phrase_count: '通用套话命中数',
  deterministic_starred_count: '原文★▲条款扫描数',
  budget_display: '招标预算/限价',
  summary: '核查汇总',
  veto: '是否触发一票否决',
  veto_reasons: '一票否决原因',
  coverage: '已评估维度覆盖',
  blocking_reasons: '投递阻断原因',
  manual_confirm_required: '待人工确认项',
  checked_types: '已完成核查项',
  missing_types: '待补充核查项',
  assessed: '已评估维度数',
  total: '总维度数',
  assessed_dimensions: '已评估维度',
  missing_dimensions: '未评估维度',
  failed_items: '不通过数',
  pending_items: '待检测数',
  manual_items: '待人工确认数',
  effective_weight: '有效权重',
  weighted_score: '加权分',
  source_types: '来源检查项',
  worst_source: '主要风险来源',
  risk_level: '风险等级',
  overall_risk: '综合风险等级',
  status: '核查状态',
  detail: '详情说明',
  description: '说明',
  suggestion: '修改建议',
  location: '文档位置',
  content: '内容',
  title: '标题',
  name: '名称',
  score: '得分',
  weight: '权重',
  rate: '比率',
  count: '数量',
  total_count: '总数',
  pass_rate: '通过率',
  score_rate: '得分率',
  max_price: '最高限价',
  bid_price: '投标报价',
  deviation: '偏离情况',
  reason: '原因',
  evidence: '核查依据',
  message: '提示信息',
  similarity: '相似度',
  whitelist_filtered: '白名单过滤',
  filtered_count: '白名单过滤条数',
  missing_sections: '缺失章节',
  anomalies: '异常项',
  rare_sequences: '异常字符序列',
  category: '类别',
  severity: '严重程度',
  check_type: '检查项',
  source_report_id: '关联报告',
  checked_at: '核查时间',
  has_critical_issues: '存在致命问题',
  note: '备注',
  unit: '单位',
  amount: '金额',
  period: '期限',
  deadline: '截止时间',
  total_score: '总分',
  obtained_score: '预计得分',
  deducted_score: '预计扣分',
  missing_score: '缺失项预计失分',
  partial_score: '不完整项扣分风险',
  max_obtainable_score: '最高预估可得',
  sections_checked: '已检章节数',
  word_count: '正文字数',
  paragraph_count: '段落数',
  risk_summary: '风险概述',
  conclusion: '核查结论',
  evaluation_status: '评估状态',
  coverage_complete: '覆盖完整',
  can_release: '是否可放行',
  gate_passed: '门禁通过',
  evaluated_count: '已评估项数',
  unevaluated_count: '未评估项数',
  not_applicable_count: '不适用项数',
  failed_checks: '执行失败项',
  missing_mandatory_checks: '未完成必检项',
  unevaluated_reason: '未评估原因',
  not_applicable_reason: '不适用依据',
  bid_source: '审查定稿快照',
};

const ENUM_ZH_LABELS: Record<string, string> = {
  critical: '极高风险',
  high: '高风险',
  medium: '中风险',
  low: '低风险',
  unrated: '未评级',
  unknown: '未评级',
  evaluated: '已评估',
  unevaluated: '未评估',
  not_applicable: '不适用',
  pass: '通过',
  passed: '通过',
  ok: '通过',
  fail: '不通过',
  failed: '不通过',
  pending: '待检测',
  manual: '待人工确认',
  warning: '警告',
  compliant: '合规',
  non_compliant: '不合规',
  partial: '部分响应',
  missing: '缺失',
  consistent: '一致',
  inconsistent: '不一致',
  assessed: '已评估',
  not_assessed: '未评估',
  skipped: '已跳过',
  llm: 'AI 深度核查',
  rule: '规则核查',
  hybrid: '规则 + AI 联合核查',
};

const KEY_TOKEN_ZH: Record<string, string> = {
  total: '总',
  count: '数量',
  rate: '比率',
  ratio: '比例',
  percent: '占比',
  score: '评分',
  risk: '风险',
  level: '等级',
  status: '状态',
  item: '项',
  items: '明细项',
  check: '核查',
  checks: '核查项',
  issue: '问题',
  issues: '问题',
  missing: '缺失',
  passed: '通过',
  pass: '通过',
  failed: '未通过',
  fail: '未通过',
  valid: '有效',
  invalid: '无效',
  summary: '汇总',
  detail: '详情',
  details: '详情',
  price: '报价',
  pricing: '报价',
  amount: '金额',
  date: '日期',
  days: '天数',
  list: '清单',
  name: '名称',
  type: '类型',
  types: '类型',
  reason: '原因',
  reasons: '原因',
  warning: '警告',
  warnings: '警告',
  error: '异常',
  errors: '异常',
  info: '信息',
  result: '结果',
  results: '结果',
  doc: '文档',
  file: '文件',
  files: '文件',
  bid: '投标',
  tender: '招标',
  section: '章节',
  sections: '章节',
  clause: '条款',
  clauses: '条款',
  cert: '证书',
  seal: '签章',
  sign: '签字',
  manual: '人工',
  auto: '自动',
  confirm: '确认',
  confirmed: '已确认',
  coverage: '覆盖度',
  dimension: '维度',
  dimensions: '维度',
  report: '报告',
  reports: '报告',
  max: '最高',
  min: '最低',
  avg: '平均',
  source: '来源',
  target: '目标',
  match: '匹配',
  matched: '已匹配',
  unmatched: '未匹配',
  filter: '过滤',
  filtered: '已过滤',
  duplicate: '重复',
  similarity: '相似度',
  text: '文本',
  quality: '质量',
  format: '格式',
  integrity: '完整性',
  consistency: '一致性',
  qualification: '资质',
  deposit: '保证金',
  validity: '有效期',
  signature: '签章',
  mandatory: '强制参数',
  compliance: '合规性',
  disqualification: '废标项',
};

function translateKeyToZh(rawKey: string): string {
  const key = rawKey.trim();
  if (!key) return '补充指标';
  if (/[\u4e00-\u9fa5]/.test(key)) return key;
  const direct =
    FIELD_ZH_LABELS[key] ||
    FIELD_ZH_LABELS[key.toLowerCase()] ||
    DIMENSION_LABELS[key] ||
    DIMENSION_LABELS[key.toLowerCase()] ||
    REPORT_TYPE_LABELS[key] ||
    REPORT_TYPE_LABELS[key.toLowerCase()] ||
    CHECK_TYPE_LABELS[key] ||
    CHECK_TYPE_LABELS[key.toLowerCase()];
  if (direct) return direct;

  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_\-\s]+/)
    .filter(Boolean);
  const translated = tokens.map((tok) => KEY_TOKEN_ZH[tok]).filter(Boolean);
  if (translated.length > 0) {
    return Array.from(new Set(translated)).join('');
  }
  return '其他核查指标';
}

const CHECK_CODE_PATTERN =
  /\b(doc_integrity|fit_score|ai_text|cross_check|sample_report|joint_bid|ebid_submit|pricing_logic|risk_score|full_check|upload_full_check|mandatoryReq|docIntegrity|aiTextCheck|riskScore|crossCheck|sampleReport|jointBid|ebidSubmit|pricingLogic|fitScore|fullCheck|disqualification|qualification|mandatory|compliance|consistency|duplicate|signature|validity|deposit|pricing|selfcheck)\b/g;

function humanizeCheckText(text: string): string {
  if (!text) return '';
  return text.replace(CHECK_CODE_PATTERN, (matched) => REPORT_TYPE_LABELS[matched] || matched);
}

function extractReportId(obj: unknown, fallbackId?: string | null): string | undefined {
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const rec = obj as Record<string, unknown>;
    if (typeof rec.report_id === 'string' && rec.report_id.trim()) {
      return rec.report_id.trim();
    }
    if (rec.result && typeof rec.result === 'object' && !Array.isArray(rec.result)) {
      const innerRes = rec.result as Record<string, unknown>;
      if (typeof innerRes.report_id === 'string' && innerRes.report_id.trim()) {
        return innerRes.report_id.trim();
      }
    }
    if (rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)) {
      const innerData = rec.data as Record<string, unknown>;
      if (typeof innerData.report_id === 'string' && innerData.report_id.trim()) {
        return innerData.report_id.trim();
      }
    }
  }
  if (typeof fallbackId === 'string' && fallbackId.trim()) {
    return fallbackId.trim();
  }
  return undefined;
}

function isSkippedMissingTenderEntry(rawEntry: Record<string, unknown>): boolean {
  if (rawEntry.skipped === true || rawEntry.status === 'skipped') return true;
  if (rawEntry.success === false && typeof rawEntry.error === 'string') {
    const err = rawEntry.error;
    return (
      err.includes('未提供招标文件') ||
      err.includes('缺少招标文件') ||
      err.includes('未上传招标文件') ||
      err.includes('已跳过该比对项')
    );
  }
  return false;
}

function formatCoverageSummary(cov: unknown): string {
  if (!cov) return '-';
  if (typeof cov !== 'object' || Array.isArray(cov)) {
    return renderScalarValue(cov);
  }
  const obj = cov as Record<string, unknown>;
  if (typeof obj.assessed === 'number' && typeof obj.total === 'number') {
    const missingDims = Array.isArray(obj.missing_dimensions)
      ? obj.missing_dimensions.map((d) => DIMENSION_LABELS[String(d)] || translateKeyToZh(String(d))).filter(Boolean)
      : [];
    const base = `已评估 ${obj.assessed}/${obj.total} 个风控维度`;
    return missingDims.length > 0 ? `${base}（待补评：${missingDims.join('、')}）` : `${base}（全维度覆盖）`;
  }
  if (Array.isArray(obj.checked_types) || Array.isArray(obj.missing_types)) {
    const checked = Array.isArray(obj.checked_types)
      ? obj.checked_types.map((t) => getReportTypeLabel(String(t))).filter(Boolean)
      : [];
    const missing = Array.isArray(obj.missing_types)
      ? obj.missing_types.map((t) => getReportTypeLabel(String(t))).filter(Boolean)
      : [];
    if (missing.length === 0) {
      return `自动核查已全部覆盖（已完成 ${checked.length} 项）`;
    }
    return `已完成 ${checked.length} 项自动核查，待补充 ${missing.length} 项（${missing.join('、')}）`;
  }
  return renderScalarValue(obj);
}

function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && v !== null) {
      const s = String(v).trim();
      if (s !== '' && s.toLowerCase() !== 'null' && s.toLowerCase() !== 'undefined') {
        return s;
      }
    }
  }
  return '';
}

function unwrapCheckPayload(raw: unknown): {
  payload: Record<string, unknown>;
  failed: boolean;
  errorMessage: string;
  warnings: string[];
} {
  const rawObj = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const failed = rawObj.success === false;
  const errorMessage = typeof rawObj.error === 'string' ? rawObj.error : '';
  const payload = (
    'data' in rawObj &&
    rawObj.data &&
    typeof rawObj.data === 'object' &&
    !Array.isArray(rawObj.data)
  )
    ? (rawObj.data as Record<string, unknown>)
    : rawObj;
  const rawWarnings = Array.isArray(rawObj.warnings)
    ? rawObj.warnings
    : Array.isArray(payload.warnings)
      ? payload.warnings
      : [];
  const warnings = rawWarnings.map((w) => String(w)).filter(Boolean);
  return { payload, failed, errorMessage, warnings };
}

type StatusBucket = 'fail' | 'partial' | 'pass';

interface NormalizedCompareRow {
  rowKey: string;
  idLabel: string;
  marker: '★' | '▲' | '';
  category: string;
  scoreLabel: string;
  requirement: string;
  requirementSub: string;
  sourceLocation: string;
  response: string;
  responseLocation: string;
  isSelfcheckPending: boolean;
  bucket: StatusBucket;
  statusLabel: string;
  severity: 'critical' | 'major' | 'minor' | '';
  severityLabel: string;
  gapAnalysis: string;
  suggestion: string;
}

function classifyCompareStatus(
  item: Record<string, unknown>,
  sourceKind: 'items' | 'checks' | 'issues' | 'selfcheck',
): { bucket: StatusBucket; statusLabel: string } {
  const statusRaw = strVal(item, 'status', 'response_status').toLowerCase();
  const qualityRaw = strVal(item, 'response_quality');
  const riskRaw = strVal(item, 'risk_level').toLowerCase();
  const sevRaw = strVal(item, 'severity').toLowerCase();
  const responseFound = item.response_found;

  if (sourceKind === 'issues') {
    if (sevRaw === 'high' || sevRaw === 'critical') {
      return { bucket: 'fail', statusLabel: '严重文本问题' };
    }
    if (sevRaw === 'medium') {
      return { bucket: 'partial', statusLabel: '中度问题' };
    }
    return { bucket: 'partial', statusLabel: '轻微建议' };
  }

  if (
    ['compliant', 'pass', 'passed', 'answered', 'consistent', 'ok', 'satisfied', 'matched', 'full'].includes(statusRaw) ||
    (statusRaw.includes('合规') && !statusRaw.includes('不合规')) ||
    statusRaw.includes('完整响应') ||
    (statusRaw.includes('通过') && !statusRaw.includes('不通过'))
  ) {
    const label =
      statusRaw === 'answered' ? '完整响应'
        : statusRaw === 'pass' || statusRaw === 'passed' ? '核查通过'
          : qualityRaw || '合规满足';
    return { bucket: 'pass', statusLabel: label };
  }

  if (
    ['non_compliant', 'fail', 'failed', 'missing', 'inconsistent', 'negative_deviation', 'unanswered', 'error', 'high', 'critical'].includes(statusRaw) ||
    statusRaw.includes('不合规') ||
    statusRaw.includes('未响应') ||
    statusRaw.includes('负偏离') ||
    statusRaw.includes('缺失') ||
    statusRaw.includes('不通过')
  ) {
    const label =
      qualityRaw && (qualityRaw.includes('负偏离') || qualityRaw.includes('未响应') || qualityRaw.includes('缺失'))
        ? qualityRaw
        : statusRaw === 'missing' || statusRaw === 'unanswered' ? '未响应'
          : statusRaw === 'negative_deviation' ? '负偏离'
            : statusRaw === 'fail' || statusRaw === 'failed' ? '不通过'
              : '不合规';
    return { bucket: 'fail', statusLabel: label };
  }

  if (
    ['partial', 'vague', 'warning', 'pending', 'uncertain', 'review'].includes(statusRaw) ||
    statusRaw.includes('部分') ||
    statusRaw.includes('模糊') ||
    statusRaw.includes('警告')
  ) {
    const label =
      statusRaw === 'pending' ? '待自查'
        : statusRaw === 'vague' ? '表述模糊'
          : statusRaw === 'warning' ? '警告/待核实'
            : qualityRaw || '部分响应';
    return { bucket: 'partial', statusLabel: label };
  }

  // 无显式 status 字段时（如 disqualification_check 返回 response_found + response_quality + risk_level）
  if (responseFound === false || qualityRaw.includes('缺失') || qualityRaw.includes('未响应') || qualityRaw.includes('负偏离') || riskRaw === 'high') {
    return { bucket: 'fail', statusLabel: qualityRaw || (riskRaw === 'high' ? '高风险未满足' : '未响应') };
  }
  if (qualityRaw.includes('模糊') || qualityRaw.includes('部分') || riskRaw === 'medium') {
    return { bucket: 'partial', statusLabel: qualityRaw || '表述模糊' };
  }
  if (responseFound === true || qualityRaw.includes('明确') || riskRaw === 'low') {
    return { bucket: 'pass', statusLabel: qualityRaw || '已响应' };
  }
  return { bucket: 'partial', statusLabel: statusRaw || '待核实' };
}

function classifySeverity(item: Record<string, unknown>): { severity: 'critical' | 'major' | 'minor' | ''; severityLabel: string } {
  const raw = strVal(item, 'severity', 'risk_level').toLowerCase();
  if (raw === 'critical' || raw === 'high' || raw.includes('致命')) {
    return { severity: 'critical', severityLabel: '致命' };
  }
  if (raw === 'major' || raw === 'medium' || raw.includes('重要')) {
    return { severity: 'major', severityLabel: '重要' };
  }
  if (raw === 'minor' || raw === 'low' || raw.includes('一般')) {
    return { severity: 'minor', severityLabel: '一般' };
  }
  return { severity: '', severityLabel: '' };
}

function normalizeCompareRows(payload: Record<string, unknown>, checkType?: string): {
  mode: 'consistency' | 'compare' | 'summary';
  rows: NormalizedCompareRow[];
  consistencyRows: Record<string, unknown>[];
} {
  // 1) 检查是否为跨章节一致性 checks (含 location_a / location_b / value_a / value_b)
  if (Array.isArray(payload.checks)) {
    const objs = payload.checks.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'));
    const isConsistency = checkType === 'consistency' || objs.some(
      (c) => 'location_a' in c || 'location_b' in c || 'value_a' in c || 'value_b' in c || c.status === 'consistent' || c.status === 'inconsistent'
    );
    if (isConsistency) {
      return { mode: 'consistency', rows: [], consistencyRows: objs };
    }
  }

  // 2) 收集逐条对比列表：items / 非一致性 checks / issues / selfcheck categories
  let rawList: Array<{ item: Record<string, unknown>; extraCategory?: string; kind: 'items' | 'checks' | 'issues' | 'selfcheck' }> = [];

  if (Array.isArray(payload.items)) {
    rawList = payload.items
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'items' as const }));
  } else if (Array.isArray(payload.checks)) {
    rawList = payload.checks
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'checks' as const }));
  } else if (Array.isArray(payload.issues)) {
    rawList = payload.issues
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((item) => ({ item, kind: 'issues' as const }));
  } else if (Array.isArray(payload.categories)) {
    for (const cat of payload.categories) {
      if (cat && typeof cat === 'object' && Array.isArray((cat as Record<string, unknown>).items)) {
        const catName = strVal(cat as Record<string, unknown>, 'category', 'name');
        for (const sub of (cat as Record<string, unknown>).items as unknown[]) {
          if (sub && typeof sub === 'object') {
            rawList.push({ item: sub as Record<string, unknown>, extraCategory: catName, kind: 'selfcheck' });
          }
        }
      }
    }
  } else {
    return { mode: 'summary', rows: [], consistencyRows: [] };
  }

  const rows: NormalizedCompareRow[] = rawList.map(({ item, extraCategory, kind }, idx) => {
    const idLabel = strVal(item, 'param_id', 'clause_id', 'id', 'seq') || `#${idx + 1}`;
    const rawCat = extraCategory || strVal(item, 'category', 'check_type', 'type');
    const category = CHECK_TYPE_LABELS[rawCat] || rawCat;

    const reqPrimary = kind === 'issues'
      ? strVal(item, 'description', 'requirement', 'title') || '文本问题'
      : strVal(item, 'requirement', 'scoring_item', 'clause_content', 'check_name', 'content', 'item', 'title') || category || `核查项 ${idx + 1}`;

    const rawMarker = strVal(item, 'marker');
    const marker: '★' | '▲' | '' =
      rawMarker.includes('★') || reqPrimary.startsWith('★') ? '★'
        : rawMarker.includes('▲') || reqPrimary.startsWith('▲') ? '▲'
          : '';

    const reqSubParts: string[] = [];
    const certName = strVal(item, 'certificate_name');
    if (certName && certName !== reqPrimary) reqSubParts.push(`证书：${certName}`);
    const criteria = strVal(item, 'scoring_criteria', 'criteria', 'required', 'required_by_tender', 'required_period', 'tender_requirement', 'expected');
    if (criteria && criteria !== reqPrimary) reqSubParts.push(criteria);
    const requirementSub = reqSubParts.join(' · ');

    const sourceLocation = strVal(item, 'source_location', 'clause_no', 'location');

    let response = strVal(
      item,
      'response',
      'response_content',
      'actual',
      'found_content',
      'found',
      'found_in_bid',
      'actual_period',
      'bid_content',
      'original',
    );
    if (item.response_found === false && !response) {
      response = '';
    }

    const responseLocation = strVal(item, 'response_location');
    const scoreRaw = item.score;
    const scoreLabel = scoreRaw !== undefined && scoreRaw !== null && String(scoreRaw).trim() !== ''
      ? (String(scoreRaw).includes('分') ? String(scoreRaw) : `${scoreRaw}分`)
      : '';

    const { bucket, statusLabel } = classifyCompareStatus(item, kind);
    const { severity, severityLabel } = classifySeverity(item);

    const gapParts: string[] = [];
    const gap = strVal(item, 'gap_analysis');
    const deviation = strVal(item, 'deviation');
    const detail = strVal(item, 'detail');
    if (gap) gapParts.push(gap);
    if (deviation && deviation !== gap) gapParts.push(`偏差：${deviation}`);
    if (detail && detail !== gap && detail !== response && detail !== reqPrimary) gapParts.push(detail);

    const suggestion = strVal(item, 'suggestion');
    const isSelfcheckPending = kind === 'selfcheck' && strVal(item, 'status').toLowerCase() === 'pending';

    return {
      rowKey: `${idLabel}-${idx}`,
      idLabel,
      marker,
      category,
      scoreLabel,
      requirement: reqPrimary,
      requirementSub,
      sourceLocation,
      response,
      responseLocation,
      isSelfcheckPending,
      bucket,
      statusLabel,
      severity,
      severityLabel,
      gapAnalysis: gapParts.join('；'),
      suggestion,
    };
  });

  return { mode: 'compare', rows, consistencyRows: [] };
}

/** 对比结论分档 → 语义色调（徽章、对比符号） */
const BUCKET_TONE: Record<StatusBucket, Tone> = {
  fail: 'danger',
  partial: 'warning',
  pass: 'success',
};

/** 明细表行底色：不满足 / 待核实的行铺极浅的状态底色，满足的行沿用表格默认底色 */
const BUCKET_ROW_TONE: Record<StatusBucket, Tone | undefined> = {
  fail: 'danger',
  partial: 'warning',
  pass: undefined,
};

/** 手机端明细卡片：左侧状态色条 + 行底色 */
const BUCKET_CARD_CLASS: Record<StatusBucket, string> = {
  fail: 'border-l-destructive bg-destructive-soft/40',
  partial: 'border-l-warning bg-warning-soft/40',
  pass: 'border-l-success bg-card',
};

/** 严重度 → 徽章色调 */
const SEVERITY_TONE: Record<'critical' | 'major' | 'minor' | '', Tone> = {
  critical: 'danger',
  major: 'warning',
  minor: 'neutral',
  '': 'neutral',
};

function renderScalarValue(val: unknown, depth = 0): string {
  if (val === null || val === undefined) return '-';
  if (typeof val === 'boolean') return val ? '是' : '否';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '-';
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return '-';
    const lower = s.toLowerCase();
    if (ENUM_ZH_LABELS[lower]) return ENUM_ZH_LABELS[lower];
    if (DIMENSION_LABELS[s]) return DIMENSION_LABELS[s];
    if (REPORT_TYPE_LABELS[s]) return REPORT_TYPE_LABELS[s];
    if (CHECK_TYPE_LABELS[s]) return CHECK_TYPE_LABELS[s];
    return humanizeCheckText(s);
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '无';
    if (depth >= 4) return `共 ${val.length} 项`;
    const hasObjects = val.some((v) => v && typeof v === 'object' && !Array.isArray(v));
    const parts = val
      .map((v) => {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const inner = renderScalarValue(v, depth + 1);
          return inner && inner !== '-' ? `（${inner}）` : '';
        }
        return renderScalarValue(v, depth + 1);
      })
      .filter((s) => s && s !== '-');
    if (parts.length === 0) return '无';
    return parts.join(hasObjects ? '；' : '、');
  }
  if (typeof val === 'object') {
    if (depth >= 4) return '包含子项明细';
    const entries = Object.entries(val as Record<string, unknown>).filter(
      ([, v]) => v !== undefined && v !== null && v !== '',
    );
    if (entries.length === 0) return '无';
    return entries
      .map(([k, v]) => `${translateKeyToZh(k)}：${renderScalarValue(v, depth + 1)}`)
      .join('；');
  }
  return String(val);
}

function splitRadarLabel(label: string): string[] {
  const clean = label.trim();
  if (clean.length <= 5) return [clean];
  const sepIdx = clean.indexOf('与');
  if (sepIdx >= 2 && sepIdx <= clean.length - 2) {
    return [clean.slice(0, sepIdx + 1), clean.slice(sepIdx + 1)];
  }
  const mid = Math.ceil(clean.length / 2);
  return [clean.slice(0, mid), clean.slice(mid)];
}

function RiskRadarChart({ entries }: { entries: Array<{ label: string; score: number }> }) {
  if (entries.length < 3) return null;
  const vbWidth = 330;
  const vbHeight = 258;
  const cx = vbWidth / 2;
  const cy = vbHeight / 2 + 2;
  const radius = 68;
  const count = entries.length;

  const pointAt = (idx: number, ratio: number) => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / count;
    return {
      x: cx + Math.cos(angle) * radius * ratio,
      y: cy + Math.sin(angle) * radius * ratio,
      cos: Math.cos(angle),
      sin: Math.sin(angle),
    };
  };

  const rings = [0.25, 0.5, 0.75, 1];
  const dataPoints = entries.map((e, i) => pointAt(i, Math.min(1, Math.max(0.05, e.score / 100))));
  const polyPath = dataPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <svg
      className="block w-full max-w-74 h-auto shrink-0"
      width={290}
      height={226}
      viewBox={`0 0 ${vbWidth} ${vbHeight}`}
      aria-label="五维风险雷达图"
    >
      {rings.map((r) => {
        const pts = entries.map((_, i) => pointAt(i, r)).map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
        return (
          <polygon
            key={r}
            points={pts}
            fill="none"
            stroke="var(--border)"
            strokeWidth="1"
            strokeDasharray={r < 1 ? '2,2' : undefined}
          />
        );
      })}
      {entries.map((entry, idx) => {
        const end = pointAt(idx, 1);
        const isVerticalAxis = Math.abs(end.cos) < 0.22;
        const textAnchor: 'start' | 'middle' | 'end' = isVerticalAxis
          ? 'middle'
          : end.cos > 0
            ? 'start'
            : 'end';
        const lblRatio = isVerticalAxis ? 1.24 : 1.16;
        const lbl = pointAt(idx, lblRatio);
        const lines = splitRadarLabel(entry.label);
        const lineHeight = 13;
        const startY = lbl.y - ((lines.length - 1) * lineHeight) / 2;

        return (
          <g key={entry.label}>
            <line x1={cx} y1={cy} x2={end.x} y2={end.y} stroke="var(--border)" strokeWidth="1" />
            <text
              x={lbl.x}
              y={startY}
              textAnchor={textAnchor}
              dominantBaseline="middle"
              fontSize="11"
              fill="var(--muted-foreground)"
            >
              {lines.map((line, li) => (
                <tspan key={li} x={lbl.x} dy={li === 0 ? 0 : lineHeight}>
                  {line}
                </tspan>
              ))}
            </text>
          </g>
        );
      })}
      <polygon points={polyPath} fill="var(--destructive)" fillOpacity={0.16} stroke="var(--destructive)" strokeWidth="1.8" />
      {dataPoints.map((p, idx) => (
        <circle key={idx} cx={p.x} cy={p.y} r="3.2" fill="var(--destructive)">
          <title>{`${entries[idx].label}：${entries[idx].score} 分`}</title>
        </circle>
      ))}
    </svg>
  );
}

const MANUAL_SELFCHECK_IDS = new Set(['SC-04', 'SC-11', 'SC-12', 'SC-19']);

interface SelfcheckFlatItem {
  id: string;
  category: string;
  name: string;
  status: 'pass' | 'fail' | 'pending' | 'manual';
  isManualItem: boolean;
  detail: string;
  suggestion: string;
}

function extractSelfcheckItems(payload: Record<string, unknown>): SelfcheckFlatItem[] {
  const out: SelfcheckFlatItem[] = [];
  const pushOne = (raw: Record<string, unknown>, category: string, idx: number) => {
    const id = strVal(raw, 'id', 'code', 'item_id') || `SC-${String(idx + 1).padStart(2, '0')}`;
    const name = strVal(raw, 'name', 'title', 'check_name', 'item', 'requirement', 'content') || id;
    const rawSt = strVal(raw, 'status').toLowerCase();
    const isManualItem =
      MANUAL_SELFCHECK_IDS.has(id) ||
      rawSt === 'manual' ||
      raw.requires_manual === true ||
      raw.manual === true;
    let status: 'pass' | 'fail' | 'pending' | 'manual' = 'pending';
    if (rawSt === 'pass' || rawSt === 'passed' || rawSt === 'ok' || rawSt === 'confirmed') status = 'pass';
    else if (rawSt === 'fail' || rawSt === 'failed' || rawSt === 'error') status = 'fail';
    else if (rawSt === 'manual' || raw.requires_manual === true || raw.manual === true) status = 'manual';
    else status = 'pending';
    out.push({
      id,
      category: category || strVal(raw, 'category'),
      name,
      status,
      isManualItem,
      detail: strVal(raw, 'detail', 'reason', 'evidence', 'message'),
      suggestion: strVal(raw, 'suggestion', 'action'),
    });
  };

  if (Array.isArray(payload.categories)) {
    let idx = 0;
    for (const cat of payload.categories) {
      if (cat && typeof cat === 'object') {
        const catObj = cat as Record<string, unknown>;
        const catName = strVal(catObj, 'category', 'name');
        if (Array.isArray(catObj.items)) {
          for (const sub of catObj.items) {
            if (sub && typeof sub === 'object') {
              pushOne(sub as Record<string, unknown>, catName, idx++);
            }
          }
        }
      }
    }
  } else if (Array.isArray(payload.items)) {
    payload.items.forEach((sub, idx) => {
      if (sub && typeof sub === 'object') {
        pushOne(sub as Record<string, unknown>, '', idx);
      }
    });
  }
  return out;
}

function StructuredCheckView({
  raw,
  checkType,
  compact = false,
  onSaveSelfcheckManual,
  onRerunSelfcheckMissing,
  selfcheckBusy = false,
  onJumpToChapter,
}: {
  raw: unknown;
  checkType?: string;
  compact?: boolean;
  onSaveSelfcheckManual?: (confirmations: Record<string, boolean>) => Promise<void>;
  onRerunSelfcheckMissing?: () => Promise<void>;
  selfcheckBusy?: boolean;
  onJumpToChapter?: (input: CheckItemJumpInput) => void;
}) {
  const { isMobile } = useResponsive();
  const [statusFilter, setStatusFilter] = useState<'all' | StatusBucket>('all');
  const [selfcheckFilter, setSelfcheckFilter] = useState<'all' | 'pass' | 'fail' | 'pending' | 'manual'>('all');
  const [manualChecked, setManualChecked] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const checkTypeLabel = getReportTypeLabel(checkType);

  const renderJumpChapterButton = (input: CheckItemJumpInput) => {
    if (!onJumpToChapter) return null;
    return (
      <Button
        variant="secondary"
        size="sm"
        type="button"
        onClick={() => onJumpToChapter(input)}
        className="mt-1.5 h-6 px-2 py-0 text-2xs"
      >
        <Edit3 className="size-3" />
        <span>去对应章修改</span>
      </Button>
    );
  };

  const { payload, failed, errorMessage, warnings } = unwrapCheckPayload(raw);
  const normalized = normalizeCompareRows(payload, checkType);
  const isSelfcheckMode =
    checkType === 'selfcheck' ||
    (payload.can_submit !== undefined && (Array.isArray(payload.categories) || Array.isArray(payload.items)));

  // 初始化人工确认项勾选状态：将已转为 pass 或在 manual_confirmed_ids 中的人工项预置勾选，避免保存时丢失历史确认
  useEffect(() => {
    if (!isSelfcheckMode) return;
    const flatItems = extractSelfcheckItems(payload);
    const confirmedFromPayload = new Set<string>(
      Array.isArray(payload.manual_confirmed_ids)
        ? payload.manual_confirmed_ids.map((x) => String(x).trim()).filter(Boolean)
        : [],
    );
    const nextChecked: Record<string, boolean> = {};
    for (const it of flatItems) {
      if (it.isManualItem) {
        nextChecked[it.id] = it.status === 'pass' || confirmedFromPayload.has(it.id);
      }
    }
    setManualChecked(nextChecked);
  }, [raw, isSelfcheckMode]);

  // 识别评估状态与风险等级（严禁将未评估 / unrated 误标为低风险）
  const evaluationStatus = strVal(payload, 'evaluation_status').toLowerCase();
  const isUnevaluated =
    evaluationStatus === 'unevaluated' ||
    payload.execution_failed === true ||
    payload.coverage_complete === false;
  const isNotApplicable = evaluationStatus === 'not_applicable';
  let riskLevel = strVal(payload, 'risk_level', 'overall_risk').toLowerCase();
  if (isNotApplicable && !riskLevel) {
    riskLevel = 'not_applicable';
  }
  if (!riskLevel) {
    if (payload.has_critical_issues === true || payload.disqualification_risk === true) {
      riskLevel = 'high';
    } else if (isUnevaluated) {
      riskLevel = 'unrated';
    } else if (payload.can_submit === false) {
      riskLevel = Number(payload.failed_items || 0) > 0 ? 'high' : 'unrated';
    } else if (normalized.mode === 'compare') {
      if (normalized.rows.length === 0) riskLevel = 'unrated';
      else if (normalized.rows.some((r) => r.bucket === 'fail')) riskLevel = 'high';
      else if (normalized.rows.some((r) => r.bucket === 'partial')) riskLevel = 'medium';
      else riskLevel = 'low';
    } else if (normalized.mode === 'consistency') {
      if (normalized.consistencyRows.length === 0) riskLevel = 'unrated';
      else if (normalized.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'inconsistent')) riskLevel = 'high';
      else if (normalized.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'warning')) riskLevel = 'medium';
      else riskLevel = 'low';
    } else if (typeof payload.fit_score === 'number') {
      riskLevel = payload.fit_score < 60 ? 'high' : payload.fit_score < 80 ? 'medium' : 'low';
    } else {
      riskLevel = 'unrated';
    }
  }
  if (isUnevaluated && riskLevel === 'low') {
    riskLevel = 'unrated';
  }

  const isUnratedRisk = riskLevel === 'unrated' || riskLevel === 'unknown' || riskLevel === 'not_assessed';
  const isNaRisk = riskLevel === 'not_applicable' || isNotApplicable;
  const riskTone: Tone =
    riskLevel === 'high' || riskLevel === 'critical'
      ? 'danger'
      : riskLevel === 'medium' || isUnratedRisk
        ? 'warning'
        : isNaRisk
          ? 'neutral'
          : 'success';
  const riskLabel =
    riskLevel === 'high' || riskLevel === 'critical'
      ? '高风险'
      : isUnratedRisk
        ? '未评级（未完成评估）'
        : isNaRisk
          ? '不适用'
          : riskLevel === 'medium'
            ? '中风险'
            : '低风险';
  const unevaluatedReason = strVal(payload, 'unevaluated_reason', 'conclusion');
  const notApplicableReason = strVal(payload, 'not_applicable_reason');

  const rawRecord = (raw && typeof raw === 'object' && !Array.isArray(raw))
    ? (raw as Record<string, unknown>)
    : {};
  const isSkippedNoTender = isSkippedMissingTenderEntry(rawRecord);

  const q = searchQuery.trim().toLowerCase();

  // ── 渲染未传招标文件自动跳过态（中性样式，非异常） ──
  if (isSkippedNoTender && Object.keys(payload).length === 0) {
    return (
      <Alert variant="info">
        <Info />
        <AlertDescription>未传招标文件，已跳过此项。</AlertDescription>
      </Alert>
    );
  }

  // ── 渲染错误态 ──
  if (failed && errorMessage && Object.keys(payload).length === 0) {
    return (
      <Alert variant="danger">
        <XCircle />
        <AlertDescription>执行失败：{errorMessage}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="min-w-0 max-w-full">
      {failed && errorMessage && (
        <Alert variant={isSkippedNoTender ? 'info' : 'danger'} className="mb-3">
          {isSkippedNoTender ? <Info /> : <XCircle />}
          <AlertDescription>{isSkippedNoTender ? '未传招标文件，已跳过此项。' : `执行告警：${errorMessage}`}</AlertDescription>
        </Alert>
      )}

      {!compact && !isSelfcheckMode && (
        <Alert variant={riskTone} layout="stacked" className="mb-3.5">
          <AlertHeader>
            <AlertTitle className="flex-wrap gap-2 text-base">
              {riskLevel === 'high' || riskLevel === 'critical' ? (
                <XCircle className="size-5" />
              ) : riskLevel === 'medium' || isUnratedRisk ? (
                <AlertTriangle className="size-5" />
              ) : isNaRisk ? (
                <Info className="size-5" />
              ) : (
                <CheckCircle2 className="size-5" />
              )}
              <span>风险判定：{riskLabel}</span>
              {evaluationStatus && (
                <Badge variant={isUnratedRisk ? 'warning' : isNaRisk ? 'neutral' : 'primary'}>
                  {ENUM_ZH_LABELS[evaluationStatus] || evaluationStatus}
                </Badge>
              )}
              {payload.has_critical_issues === true && (
                <Badge variant="danger">
                  存在致命 / 废标隐患
                </Badge>
              )}
              {payload.can_release === false && !isSelfcheckMode && (
                <Badge variant="danger">禁止放行</Badge>
              )}
              {typeof payload.overall_quality === 'string' && payload.overall_quality && (
                <Badge variant="neutral" className="bg-card">
                  文本质量：{payload.overall_quality}
                </Badge>
              )}
            </AlertTitle>
            {payload.can_submit !== undefined && (
              <Badge variant={payload.can_submit ? 'success' : 'danger'}>
                {payload.can_submit ? '自查通过，可提交' : '存在未过项，暂不建议提交'}
              </Badge>
            )}
          </AlertHeader>
          {isUnratedRisk && unevaluatedReason && (
            <div className="text-xs leading-normal">
              未完成有效评估：{humanizeCheckText(unevaluatedReason)}
            </div>
          )}
          {isNaRisk && notApplicableReason && (
            <div className="text-xs leading-normal">
              不适用依据：{notApplicableReason}
            </div>
          )}
        </Alert>
      )}

      {warnings.length > 0 && (
        <Alert variant="warning" className="mb-3">
          <AlertTriangle />
          <AlertDescription>{warnings.join('；')}</AlertDescription>
        </Alert>
      )}

      {/* ════════════════ 模式 S: 20 项废标自查四态视图 (selfcheck) ════════════════ */}
      {isSelfcheckMode && (() => {
        const items = extractSelfcheckItems(payload);
        const canEditManual = Boolean(onSaveSelfcheckManual);
        const confirmedFromPayload = new Set<string>(
          Array.isArray(payload.manual_confirmed_ids)
            ? payload.manual_confirmed_ids.map((x) => String(x).trim()).filter(Boolean)
            : [],
        );

        // 四态严格互斥且完备（pass + fail + pending + manual 恒等于总项数，不超 20 项）
        const enrichedItems = items.map((it) => {
          const initialChecked = it.isManualItem && (it.status === 'pass' || confirmedFromPayload.has(it.id));
          const isManualConfirmed = it.isManualItem
            ? (canEditManual ? (it.id in manualChecked ? Boolean(manualChecked[it.id]) : initialChecked) : initialChecked)
            : false;
          const effectiveStatus: 'pass' | 'fail' | 'pending' | 'manual' = it.isManualItem
            ? (isManualConfirmed ? 'pass' : 'manual')
            : it.status;
          return { ...it, initialChecked, isManualConfirmed, effectiveStatus };
        });

        const currentConfirmations: Record<string, boolean> = {};
        for (const it of enrichedItems) {
          if (it.isManualItem) {
            currentConfirmations[it.id] = it.isManualConfirmed;
          }
        }

        const passCnt = enrichedItems.filter((i) => i.effectiveStatus === 'pass').length;
        const failCnt = enrichedItems.filter((i) => i.effectiveStatus === 'fail').length;
        const pendingCnt = enrichedItems.filter((i) => i.effectiveStatus === 'pending').length;
        const manualPendingCnt = enrichedItems.filter((i) => i.effectiveStatus === 'manual').length;
        const manualTotalCnt = enrichedItems.filter((i) => i.isManualItem).length;
        const hasUnsavedManual =
          canEditManual &&
          enrichedItems.some((i) => i.isManualItem && i.isManualConfirmed !== i.initialChecked);

        const canSubmit = Boolean(payload.can_submit) && failCnt === 0 && pendingCnt === 0;
        const blockingReasons = Array.isArray(payload.blocking_reasons)
          ? payload.blocking_reasons.map((x) => humanizeCheckText(String(x))).filter(Boolean)
          : [];
        const manualUncheckedItems = enrichedItems.filter((i) => i.isManualItem && !i.isManualConfirmed);
        const covObj = (payload.coverage && typeof payload.coverage === 'object')
          ? (payload.coverage as Record<string, unknown>)
          : null;

        const filteredItems = enrichedItems.filter((it) => {
          if (selfcheckFilter !== 'all' && it.effectiveStatus !== selfcheckFilter) {
            return false;
          }
          if (q) {
            const hay = `${it.id} ${it.category} ${it.name} ${it.detail} ${it.suggestion}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return (
          <div className="flex flex-col gap-3.5">
            {/* 投递就绪结论卡片 */}
            <Alert variant={canSubmit ? 'success' : 'danger'} layout="stacked">
              <AlertHeader>
                <AlertTitle className="flex-wrap gap-2 text-base font-bold">
                  {canSubmit ? <CheckCircle2 className="size-5" /> : <XCircle className="size-5" />}
                  <span>{canSubmit ? '投递就绪：全部自动核查项已通过，满足投递条件' : '存在阻断或待检项，当前暂不建议直接投递'}</span>
                  {hasUnsavedManual && (
                    <Badge variant="warning">人工核销有未保存修改</Badge>
                  )}
                </AlertTitle>
                <div className="flex flex-wrap gap-2">
                  {onRerunSelfcheckMissing && pendingCnt > 0 && (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={selfcheckBusy}
                      onClick={() => void onRerunSelfcheckMissing()}
                    >
                      <RefreshCw />
                      <span>{selfcheckBusy ? '补跑中...' : `补跑缺失自动项 (${pendingCnt})`}</span>
                    </Button>
                  )}
                  {onSaveSelfcheckManual && manualTotalCnt > 0 && (
                    <Button
                      variant={hasUnsavedManual ? 'primary' : 'secondary'}
                      size="sm"
                      type="button"
                      disabled={selfcheckBusy}
                      onClick={() => void onSaveSelfcheckManual(currentConfirmations)}
                    >
                      <ClipboardCheck />
                      <span>{selfcheckBusy ? '保存中...' : '保存人工核销记录'}</span>
                    </Button>
                  )}
                </div>
              </AlertHeader>
              {blockingReasons.length > 0 && (
                <div className="text-xs leading-relaxed">
                  <strong>阻断原因：</strong>
                  {blockingReasons.join('；')}
                </div>
              )}
              {manualUncheckedItems.length > 0 && (
                <div className="text-xs leading-normal">
                  <strong>待线下核验项（盖章 / 密封 / 原件核验）：</strong>
                  {manualUncheckedItems.map((i) => `${i.id} ${i.name}`).join('；')}
                </div>
              )}
              {!canEditManual && manualTotalCnt > 0 && (
                <div className="text-xs text-muted-foreground">
                  仅站内项目可保存人工核销记录。
                </div>
              )}
              {covObj && (
                <div className="text-xs opacity-92">
                  核查覆盖：{formatCoverageSummary(covObj)}
                </div>
              )}
            </Alert>

            {/* 四态筛选条（四项严格互斥，计数即统计） */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
              <ToggleGroup
                type="single"
                variant="segmented"
                size="sm"
                rovingFocus={false}
                aria-label="自查清单状态筛选"
                value={selfcheckFilter}
                onValueChange={(next) => {
                  // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                  if (next) setSelfcheckFilter(next as typeof selfcheckFilter);
                }}
              >
                {([
                  { key: 'all' as const, label: '全部', count: enrichedItems.length },
                  { key: 'fail' as const, label: '不通过', count: failCnt },
                  { key: 'pending' as const, label: '待检测', count: pendingCnt },
                  { key: 'manual' as const, label: '待人工确认', count: manualPendingCnt },
                  { key: 'pass' as const, label: '已通过', count: passCnt },
                ]).map((tab) => (
                  <ToggleGroupItem key={tab.key} value={tab.key}>
                    <span>{tab.label}</span>
                    <TabsCount>{tab.count}</TabsCount>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <InputGroup
                size="sm"
                className="min-w-0 flex-[1_1_100%] max-md:w-full md:min-w-52.5 md:flex-[0_1_280px]"
              >
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索编号、自查项或说明..."
                />
              </InputGroup>
            </div>

            {/* 自查四态明细：桌面端表格，手机端每项一张卡片（不再横向滚动表格） */}
            {(() => {
              const viewRows = filteredItems.map((it) => {
                const badgeTone: Tone = it.effectiveStatus === 'pass'
                  ? 'success'
                  : it.effectiveStatus === 'fail'
                    ? 'danger'
                    : it.effectiveStatus === 'manual'
                      ? 'primary'
                      : 'warning';
                const statusText = it.isManualItem
                  ? (it.isManualConfirmed ? '已人工确认' : '待人工确认')
                  : it.effectiveStatus === 'pass'
                    ? '已通过'
                    : it.effectiveStatus === 'fail'
                      ? '不通过'
                      : '待检测';
                return {
                  it,
                  badgeTone,
                  statusText,
                  displayDetail: humanizeCheckText(it.detail),
                  displaySuggestion: humanizeCheckText(it.suggestion),
                };
              });

              // 状态徽章；可人工核销的项前面带勾选框（整块可点）
              const renderStatus = ({ it, badgeTone, statusText }: (typeof viewRows)[number]) =>
                it.isManualItem && canEditManual ? (
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      checked={it.isManualConfirmed}
                      onCheckedChange={(v) =>
                        setManualChecked((prev) => ({ ...prev, [it.id]: v === true }))
                      }
                    />
                    <Badge variant={badgeTone}>{statusText}</Badge>
                  </label>
                ) : (
                  <Badge variant={badgeTone}>{statusText}</Badge>
                );

              if (isMobile) {
                return viewRows.length > 0 ? (
                  <div className="flex flex-col gap-2.5">
                    {viewRows.map((row) => (
                      <div
                        key={row.it.id}
                        className={cn(
                          'flex flex-col gap-2 rounded-lg border border-l-3 p-3',
                          toneBorderL[row.badgeTone],
                          row.it.effectiveStatus === 'fail' ? 'bg-destructive-soft/40' : 'bg-card',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-semibold">{row.it.id}</span>
                            <Badge variant="neutral" size="sm">{row.it.category || '常规'}</Badge>
                          </div>
                          {renderStatus(row)}
                        </div>
                        <div className="text-sm leading-normal font-medium text-foreground">{row.it.name}</div>
                        {(row.displayDetail || row.displaySuggestion) && (
                          <div className="text-xs leading-normal text-muted-foreground">
                            {row.displayDetail && <div>{row.displayDetail}</div>}
                            {row.displaySuggestion && <div className="mt-1 text-primary">建议：{row.displaySuggestion}</div>}
                          </div>
                        )}
                        {(row.it.effectiveStatus === 'fail' || row.it.effectiveStatus === 'pending') &&
                          renderJumpChapterButton({
                            locationClues: [row.it.category, row.displayDetail],
                            titleClue: row.it.name,
                            requirement: row.it.name,
                            gapAnalysis: row.displayDetail,
                            suggestion: row.displaySuggestion || row.displayDetail,
                            checkLabel: '废标自查',
                          })}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="p-6 text-center text-sm text-muted-foreground">当前筛选条件下无匹配自查项</div>
                );
              }

              return (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-23">编号</TableHead>
                      <TableHead className="w-27.5">分类</TableHead>
                      <TableHead>自查项目</TableHead>
                      <TableHead className="w-37.5">当前状态</TableHead>
                      <TableHead>详情与处理建议</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {viewRows.length > 0 ? viewRows.map((row) => (
                      <TableRow key={row.it.id} tone={row.it.effectiveStatus === 'fail' ? 'danger' : undefined}>
                        <TableCell className="font-mono font-semibold">{row.it.id}</TableCell>
                        <TableCell><Badge variant="neutral">{row.it.category || '常规'}</Badge></TableCell>
                        <TableCell className="font-medium text-foreground">{row.it.name}</TableCell>
                        <TableCell>{renderStatus(row)}</TableCell>
                        <TableCell className="text-xs leading-normal text-muted-foreground">
                          {row.displayDetail && <div>{row.displayDetail}</div>}
                          {row.displaySuggestion && <div className="mt-1 text-primary">建议：{row.displaySuggestion}</div>}
                          {!row.displayDetail && !row.displaySuggestion && '-'}
                          {(row.it.effectiveStatus === 'fail' || row.it.effectiveStatus === 'pending') && (
                            <div>
                              {renderJumpChapterButton({
                                locationClues: [row.it.category, row.displayDetail],
                                titleClue: row.it.name,
                                requirement: row.it.name,
                                gapAnalysis: row.displayDetail,
                                suggestion: row.displaySuggestion || row.displayDetail,
                                checkLabel: '废标自查',
                              })}
                            </div>
                          )}
                        </TableCell>
                      </TableRow>
                    )) : (
                      <TableEmpty colSpan={5} className="p-6 text-center text-muted-foreground">
                        当前筛选条件下无匹配自查项
                      </TableEmpty>
                    )}
                  </TableBody>
                </Table>
              );
            })()}
          </div>
        );
      })()}

      {/* ════════════════ 模式 B: 跨章节一致性对比表 (consistency) ════════════════ */}
      {!isSelfcheckMode && normalized.mode === 'consistency' && (() => {
        const rows = normalized.consistencyRows;
        const passCnt = rows.filter((c) => strVal(c, 'status').toLowerCase() === 'consistent').length;
        const failCnt = rows.filter((c) => strVal(c, 'status').toLowerCase() === 'inconsistent').length;
        const warnCnt = rows.length - passCnt - failCnt;

        const filtered = rows.filter((c) => {
          const st = strVal(c, 'status').toLowerCase();
          const b: StatusBucket = st === 'consistent' ? 'pass' : st === 'inconsistent' ? 'fail' : 'partial';
          if (statusFilter !== 'all' && b !== statusFilter) return false;
          if (q) {
            const hay = `${strVal(c, 'check_name', 'check_type')} ${strVal(c, 'location_a')} ${strVal(c, 'value_a')} ${strVal(c, 'location_b')} ${strVal(c, 'value_b')} ${strVal(c, 'suggestion')}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        return (
          <div className="min-w-0 max-w-full">
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
              <ToggleGroup
                type="single"
                variant="segmented"
                size="sm"
                rovingFocus={false}
                aria-label="一致性状态筛选"
                value={statusFilter}
                onValueChange={(next) => {
                  // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                  if (next) setStatusFilter(next as typeof statusFilter);
                }}
              >
                {([
                  { key: 'all' as const, label: '全部', count: rows.length },
                  { key: 'fail' as const, label: '不一致', count: failCnt },
                  { key: 'partial' as const, label: '待核实', count: warnCnt },
                  { key: 'pass' as const, label: '一致', count: passCnt },
                ]).map((tab) => (
                  <ToggleGroupItem key={tab.key} value={tab.key}>
                    <span>{tab.label}</span>
                    <TabsCount>{tab.count}</TabsCount>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <InputGroup
                size="sm"
                className="min-w-0 flex-[1_1_100%] max-md:w-full md:min-w-55 md:flex-[0_1_280px]"
              >
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索核查项、位置或提取值..."
                />
                {searchQuery && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setSearchQuery('')}>
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </div>

            {(() => {
              const viewRows = filtered.map((c, idx) => {
                const st = strVal(c, 'status').toLowerCase();
                const b: StatusBucket = st === 'consistent' ? 'pass' : st === 'inconsistent' ? 'fail' : 'partial';
                const { severity, severityLabel } = classifySeverity(c);
                const checkTypeKey = strVal(c, 'check_type');
                const checkTypeZh = CHECK_TYPE_LABELS[checkTypeKey] || checkTypeKey;
                return { c, idx, b, tone: BUCKET_TONE[b], severity, severityLabel, checkTypeZh };
              });

              // A / B 两处取值之间的对比符号（= / ≠ / 待核实）
              const renderCompareMark = ({ b, tone }: (typeof viewRows)[number]) => (
                <span
                  className={cn(
                    'inline-flex size-6.5 shrink-0 items-center justify-center rounded-full border text-xs font-bold',
                    toneSoftBg[tone],
                    toneTextStrong[tone],
                    toneBorder[tone],
                  )}
                >
                  {b === 'pass' ? '=' : b === 'fail' ? '≠' : <ArrowLeftRight className="size-3" />}
                </span>
              );

              const renderValue = (row: (typeof viewRows)[number], side: 'a' | 'b') => (
                <>
                  <div className={cn('font-semibold', side === 'b' && row.b === 'fail' ? 'text-destructive' : 'text-foreground')}>
                    {strVal(row.c, side === 'a' ? 'value_a' : 'value_b') || <span className="text-muted-foreground">-</span>}
                  </div>
                  {strVal(row.c, side === 'a' ? 'location_a' : 'location_b') && (
                    <div className="mt-1 text-xs text-muted-foreground">
                      位置：{strVal(row.c, side === 'a' ? 'location_a' : 'location_b')}
                    </div>
                  )}
                </>
              );

              const conclusionText = (b: StatusBucket) => (b === 'pass' ? '一致' : b === 'fail' ? '不一致' : '待核实');

              // 手机端：每条核查一张卡片，A / B 取值左右并排、对比符号居中，修正建议在下方
              if (isMobile) {
                return viewRows.length > 0 ? (
                  <div className="flex flex-col gap-2.5">
                    {viewRows.map((row) => (
                      <div
                        key={row.idx}
                        className={cn('flex flex-col gap-2 rounded-lg border border-l-3 p-3', BUCKET_CARD_CLASS[row.b])}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="text-sm font-semibold text-foreground">
                              {strVal(row.c, 'check_name') || row.checkTypeZh || `核查项 ${row.idx + 1}`}
                            </span>
                            {row.checkTypeZh && <Badge variant="neutral" size="sm">{row.checkTypeZh}</Badge>}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={row.tone}>{conclusionText(row.b)}</Badge>
                            {row.severityLabel && (
                              <Badge variant={SEVERITY_TONE[row.severity]} size="sm">{row.severityLabel}</Badge>
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 rounded-sm border bg-card px-2.5 py-2 text-xs leading-normal break-words">
                          <div className="min-w-0">
                            <div className="mb-0.5 text-2xs text-muted-foreground">位置 A</div>
                            {renderValue(row, 'a')}
                          </div>
                          {renderCompareMark(row)}
                          <div className="min-w-0">
                            <div className="mb-0.5 text-2xs text-muted-foreground">位置 B</div>
                            {renderValue(row, 'b')}
                          </div>
                        </div>
                        {strVal(row.c, 'suggestion') && (
                          <div className="text-xs leading-normal text-body">
                            <strong>修正建议：</strong>{strVal(row.c, 'suggestion')}
                          </div>
                        )}
                        {(row.b === 'fail' || row.b === 'partial') &&
                          renderJumpChapterButton({
                            locationClues: [strVal(row.c, 'location_a'), strVal(row.c, 'location_b')],
                            titleClue: strVal(row.c, 'check_name') || row.checkTypeZh,
                            requirement: strVal(row.c, 'check_name') || row.checkTypeZh,
                            suggestion:
                              strVal(row.c, 'suggestion') ||
                              `请核对并统一「${strVal(row.c, 'location_a') || '位置A'}」与「${strVal(row.c, 'location_b') || '位置B'}」处表述不一致问题`,
                            checkLabel: '一致性校验',
                          })}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="p-6 text-center text-sm text-muted-foreground">当前筛选条件下无匹配记录</div>
                );
              }

              return (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-40">核查项</TableHead>
                      <TableHead className="w-[22%]">位置 A 及提取值</TableHead>
                      <TableHead className="w-11 text-center">对比</TableHead>
                      <TableHead className="w-[22%]">位置 B 及提取值</TableHead>
                      <TableHead className="w-28">一致性结论</TableHead>
                      <TableHead>修正建议</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {viewRows.length > 0 ? viewRows.map((row) => (
                      <TableRow key={row.idx} tone={BUCKET_ROW_TONE[row.b]}>
                        <TableCell className="align-top">
                          <div className="font-semibold text-foreground">
                            {strVal(row.c, 'check_name') || row.checkTypeZh || `核查项 ${row.idx + 1}`}
                          </div>
                          {row.checkTypeZh && (
                            <Badge variant="neutral" size="sm" className="mt-1.5">
                              {row.checkTypeZh}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="align-top leading-normal">{renderValue(row, 'a')}</TableCell>
                        <TableCell className="px-1.5 py-2.5 text-center align-middle">{renderCompareMark(row)}</TableCell>
                        <TableCell className="align-top leading-normal">{renderValue(row, 'b')}</TableCell>
                        <TableCell className="align-top">
                          <Badge variant={row.tone}>{conclusionText(row.b)}</Badge>
                          {row.severityLabel && (
                            <div className="mt-1.5">
                              <Badge variant={SEVERITY_TONE[row.severity]} size="sm">
                                {row.severityLabel}
                              </Badge>
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="align-top leading-relaxed text-body">
                          <div>{strVal(row.c, 'suggestion') || <span className="text-muted-foreground">-</span>}</div>
                          {(row.b === 'fail' || row.b === 'partial') &&
                            renderJumpChapterButton({
                              locationClues: [strVal(row.c, 'location_a'), strVal(row.c, 'location_b')],
                              titleClue: strVal(row.c, 'check_name') || row.checkTypeZh,
                              requirement: strVal(row.c, 'check_name') || row.checkTypeZh,
                              suggestion:
                                strVal(row.c, 'suggestion') ||
                                `请核对并统一「${strVal(row.c, 'location_a') || '位置A'}」与「${strVal(row.c, 'location_b') || '位置B'}」处表述不一致问题`,
                              checkLabel: '一致性校验',
                            })}
                        </TableCell>
                      </TableRow>
                    )) : (
                      <TableEmpty colSpan={6} className="p-8 text-center text-muted-foreground">
                        当前筛选条件下无匹配记录
                      </TableEmpty>
                    )}
                  </TableBody>
                </Table>
              );
            })()}
          </div>
        );
      })()}

      {/* ════════════════ 模式 A: 招投标逐点对比明细表 ════════════════ */}
      {!isSelfcheckMode && normalized.mode === 'compare' && (() => {
        const allRows = normalized.rows;
        const passCnt = allRows.filter((r) => r.bucket === 'pass').length;
        const partialCnt = allRows.filter((r) => r.bucket === 'partial').length;
        const failCnt = allRows.filter((r) => r.bucket === 'fail').length;

        const filteredRows = allRows.filter((r) => {
          if (statusFilter !== 'all' && r.bucket !== statusFilter) return false;
          if (q) {
            const hay = `${r.idLabel} ${r.category} ${r.requirement} ${r.requirementSub} ${r.sourceLocation} ${r.response} ${r.responseLocation} ${r.gapAnalysis} ${r.suggestion}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });

        const riskAssessment = (
          payload.risk_assessment &&
          typeof payload.risk_assessment === 'object' &&
          !Array.isArray(payload.risk_assessment)
        )
          ? (payload.risk_assessment as Record<string, unknown>)
          : null;

        const coverageRate = payload.coverage_rate !== undefined && payload.coverage_rate !== null
          ? String(payload.coverage_rate)
          : '';

        // 附加专项摘要块（qualification_summary / consortium_info / ebid_summary / pricing_summary / by_type）
        const extraSummaryKeys = ['qualification_summary', 'consortium_info', 'ebid_summary', 'pricing_summary', 'by_type'] as const;
        const extraSummaryEntries: Array<{ label: string; value: string }> = [];
        for (const sk of extraSummaryKeys) {
          const obj = payload[sk];
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
              extraSummaryEntries.push({
                label: translateKeyToZh(k),
                value: renderScalarValue(v),
              });
            }
          }
        }

        return (
          <div className="min-w-0 max-w-full">
            {/* 交叉比对预计失分风险 & 覆盖率汇总条 */}
            {(riskAssessment || coverageRate) && (
              <div
                className="mb-3 flex flex-wrap items-center gap-2.5 rounded-lg border bg-muted/50 px-3.5 py-2.5"
              >
                {coverageRate && (
                  <div className="inline-flex items-center gap-2 rounded-sm border bg-card px-3 py-1.5">
                    <span className="text-xs text-muted-foreground">评分项响应覆盖率</span>
                    <span className="text-base font-bold text-primary tabular-nums">
                      {coverageRate.includes('%') ? coverageRate : `${coverageRate}%`}
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.missing_score !== undefined && (
                  <div className="inline-flex items-center gap-2 rounded-sm border border-destructive-border bg-card px-3 py-1.5">
                    <span className="text-xs text-muted-foreground">缺失项预计失分</span>
                    <span className="text-base font-bold text-destructive tabular-nums">
                      -{String(riskAssessment.missing_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.partial_score !== undefined && (
                  <div className="inline-flex items-center gap-2 rounded-sm border border-warning-border bg-card px-3 py-1.5">
                    <span className="text-xs text-muted-foreground">不完整项扣分风险</span>
                    <span className="text-base font-bold text-warning-strong tabular-nums">
                      -{String(riskAssessment.partial_score)} 分
                    </span>
                  </div>
                )}
                {riskAssessment && riskAssessment.max_obtainable_score !== undefined && (
                  <div className="inline-flex items-center gap-2 rounded-sm border border-success-border bg-card px-3 py-1.5">
                    <span className="text-xs text-muted-foreground">最高预估可得</span>
                    <span className="text-base font-bold text-success-strong tabular-nums">
                      {String(riskAssessment.max_obtainable_score)} 分
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* 专项附加摘要条 */}
            {extraSummaryEntries.length > 0 && (
              <div className="mb-3 flex flex-wrap gap-2">
                {extraSummaryEntries.map((entry, idx) => (
                  <div
                    className="rounded-sm border bg-muted/50 px-2.5 py-1 text-xs text-body"
                    key={idx}
                  >
                    <span className="text-muted-foreground">{entry.label}：</span>
                    <span className="font-semibold">{entry.value}</span>
                  </div>
                ))}
              </div>
            )}

            {/* 筛选分段 + 关键词搜索栏 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
              <ToggleGroup
                type="single"
                variant="segmented"
                size="sm"
                rovingFocus={false}
                aria-label="对比状态筛选"
                value={statusFilter}
                onValueChange={(next) => {
                  // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
                  if (next) setStatusFilter(next as typeof statusFilter);
                }}
              >
                {([
                  { key: 'all' as const, label: '全部', count: allRows.length },
                  { key: 'fail' as const, label: '不满足', count: failCnt },
                  { key: 'partial' as const, label: '待核实', count: partialCnt },
                  { key: 'pass' as const, label: '满足', count: passCnt },
                ]).map((tab) => (
                  <ToggleGroupItem key={tab.key} value={tab.key}>
                    <span>{tab.label}</span>
                    <TabsCount>{tab.count}</TabsCount>
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>

              <InputGroup
                size="sm"
                className="min-w-0 flex-[1_1_100%] max-md:w-full md:min-w-55 md:flex-[0_1_300px]"
              >
                <InputGroupAddon>
                  <Search />
                </InputGroupAddon>
                <InputGroupInput
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索要求、响应内容、位置或建议..."
                />
                {searchQuery && (
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => setSearchQuery('')}>
                      <X />
                    </InputGroupButton>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </div>

            {/* 5 列招投标逐点对比明细表（移动端自动切换卡片列表防横向溢出） */}
            {isMobile ? (
              <div className="flex flex-col gap-2.5">
                {filteredRows.length > 0 ? filteredRows.map((row) => {
                  const tone = BUCKET_TONE[row.bucket];
                  return (
                    <div
                      className={cn('flex flex-col gap-2 rounded-lg border border-l-3 p-3', BUCKET_CARD_CLASS[row.bucket])}
                      key={row.rowKey}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-semibold">{row.idLabel}</span>
                          {row.marker === '★' && <Badge variant="danger" size="sm">★ 强制</Badge>}
                          {row.marker === '▲' && <Badge variant="warning" size="sm">▲ 重要</Badge>}
                          {row.category && <Badge variant="neutral" size="sm">{row.category}</Badge>}
                          {row.scoreLabel && <Badge variant="primary" size="sm">{row.scoreLabel}</Badge>}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge variant={tone}>{row.statusLabel}</Badge>
                          {row.severityLabel && <Badge variant={SEVERITY_TONE[row.severity]}>{row.severityLabel}</Badge>}
                        </div>
                      </div>
                      <div className="text-sm leading-normal font-semibold text-foreground">
                        {row.requirement}
                      </div>
                      {row.requirementSub && (
                        <div className="text-xs leading-normal text-muted-foreground">{row.requirementSub}</div>
                      )}
                      <div className="rounded-sm border bg-card px-2.5 py-2 text-xs leading-normal">
                        <div className="mb-1 text-2xs text-muted-foreground">投标响应</div>
                        {row.response ? (
                          <div className="text-body">{row.response}</div>
                        ) : row.isSelfcheckPending ? (
                          <div className="text-warning-strong italic">待核查（需运行对应专项检查）</div>
                        ) : (
                          <div className="font-medium text-destructive italic">未找到明确响应内容</div>
                        )}
                      </div>
                      {row.gapAnalysis && (
                        <div className="text-xs leading-normal text-body">
                          <strong>差距分析：</strong>{row.gapAnalysis}
                        </div>
                      )}
                      {row.suggestion && (
                        <div className="rounded-sm border border-primary-border bg-primary-soft px-2.5 py-1.5 text-xs leading-normal text-primary-strong">
                          <strong>修改建议：</strong>{row.suggestion}
                        </div>
                      )}
                      {(row.bucket === 'fail' || row.bucket === 'partial') &&
                        renderJumpChapterButton({
                          locationClues: [row.responseLocation, row.sourceLocation, row.category],
                          titleClue: row.requirement,
                          requirement: row.requirement,
                          gapAnalysis: row.gapAnalysis,
                          suggestion: row.suggestion,
                          checkLabel: checkTypeLabel,
                        })}
                    </div>
                  );
                }) : (
                  <div className="p-6 text-center text-sm text-muted-foreground">
                    {allRows.length === 0 ? '未检出明细条目' : '当前筛选或搜索条件下无匹配项'}
                  </div>
                )}
              </div>
            ) : (
            <Table containerClassName="max-w-full overflow-x-auto" className="min-w-205 table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-31.5">序号 / 标识</TableHead>
                  <TableHead className="w-[27%]">招标文件具体要求</TableHead>
                  <TableHead className="w-[24%]">投标文件响应内容</TableHead>
                  <TableHead className="w-29">对比判定</TableHead>
                  <TableHead>偏离差距与修改建议</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRows.length > 0 ? filteredRows.map((row) => {
                  const tone = BUCKET_TONE[row.bucket];

                  return (
                    <TableRow key={row.rowKey} tone={BUCKET_ROW_TONE[row.bucket]}>
                      {/* 列1：序号/标识 */}
                      <TableCell className="align-top break-words">
                        <div className="font-mono text-xs font-semibold text-body">
                          {row.idLabel}
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {row.marker === '★' && (
                            <Badge variant="danger" size="sm">
                              ★ 强制
                            </Badge>
                          )}
                          {row.marker === '▲' && (
                            <Badge variant="warning" size="sm">
                              ▲ 重要
                            </Badge>
                          )}
                          {row.category && (
                            <Badge variant="neutral" size="sm">
                              {row.category}
                            </Badge>
                          )}
                          {row.scoreLabel && (
                            <Badge variant="primary" size="sm">
                              {row.scoreLabel}
                            </Badge>
                          )}
                        </div>
                      </TableCell>

                      {/* 列2：招标文件具体要求 */}
                      <TableCell className="align-top leading-relaxed break-words">
                        <div className="font-semibold text-foreground">{row.requirement}</div>
                        {row.requirementSub && (
                          <div className="mt-1.5 rounded-sm border bg-muted/50 px-2.5 py-1.5 text-xs leading-normal text-body">
                            {row.requirementSub}
                          </div>
                        )}
                        {row.sourceLocation && (
                          <div className="mt-1.5 text-xs text-muted-foreground">
                            来源位置：{row.sourceLocation}
                          </div>
                        )}
                      </TableCell>

                      {/* 列3：投标文件响应内容 */}
                      <TableCell className="align-top leading-relaxed break-words">
                        {row.response ? (
                          <div className="text-body">{row.response}</div>
                        ) : row.isSelfcheckPending ? (
                          <div className="text-warning-strong italic">待核查（需运行对应专项检查）</div>
                        ) : (
                          <div className="font-medium text-destructive italic">未找到明确响应内容</div>
                        )}
                        {row.responseLocation && (
                          <div className="mt-1.5 text-xs text-muted-foreground">
                            响应位置：{row.responseLocation}
                          </div>
                        )}
                      </TableCell>

                      {/* 列4：对比判定 */}
                      <TableCell className="align-top">
                        <Badge variant={tone}>
                          {row.statusLabel}
                        </Badge>
                        {row.severityLabel && (
                          <div className="mt-1.5">
                            <Badge variant={SEVERITY_TONE[row.severity]} size="sm">
                              严重度：{row.severityLabel}
                            </Badge>
                          </div>
                        )}
                      </TableCell>

                      {/* 列5：偏离差距与修改建议 */}
                      <TableCell className="align-top leading-relaxed break-words">
                        {row.gapAnalysis && (
                          <div className={cn('text-body', row.suggestion ? 'mb-2' : 'mb-0')}>
                            <span className="font-semibold text-foreground">差距分析：</span>
                            {row.gapAnalysis}
                          </div>
                        )}
                        {row.suggestion && (
                          <div className="rounded-sm border border-primary-border bg-primary-soft px-2.5 py-1.5 text-xs leading-normal text-primary-strong">
                            <span className="font-semibold">修改建议：</span>
                            {row.suggestion}
                          </div>
                        )}
                        {!row.gapAnalysis && !row.suggestion && (
                          <span className="text-muted-foreground">-</span>
                        )}
                        {(row.bucket === 'fail' || row.bucket === 'partial') && (
                          <div>
                            {renderJumpChapterButton({
                              locationClues: [row.responseLocation, row.sourceLocation, row.category],
                              titleClue: row.requirement,
                              requirement: row.requirement,
                              gapAnalysis: row.gapAnalysis,
                              suggestion: row.suggestion,
                              checkLabel: checkTypeLabel,
                            })}
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                }) : (
                  <TableEmpty colSpan={5} className="p-8 text-center text-muted-foreground">
                    {allRows.length === 0 ? '未检出明细条目' : '当前筛选或搜索条件下无匹配项'}
                  </TableEmpty>
                )}
              </TableBody>
            </Table>
            )}
          </div>
        );
      })()}

      {/* ════════════════ 模式 C: 评分 / 查重 / 综合评估类结果 ════════════════ */}
      {!isSelfcheckMode && normalized.mode === 'summary' && (() => {
        // 识别综合得分字段
        let scoreTitle = '';
        let scoreNum: number | null = null;
        let scoreSuffix = '分';
        let higherIsBetter = true;

        if (payload.fit_score !== undefined && payload.fit_score !== null) {
          scoreTitle = '投标内容综合贴合度';
          scoreNum = Number(payload.fit_score);
          higherIsBetter = true;
        } else if (payload.composite_score !== undefined && payload.composite_score !== null) {
          scoreTitle = '5 维度加权综合风险分';
          scoreNum = Number(payload.composite_score);
          higherIsBetter = false;
        } else if (payload.overall_score !== undefined && payload.overall_score !== null) {
          scoreTitle = '综合评估得分';
          scoreNum = Number(payload.overall_score);
          higherIsBetter = true;
        } else if (payload.duplicate_score !== undefined && payload.duplicate_score !== null) {
          scoreTitle = '标书综合重复度';
          scoreNum = Number(payload.duplicate_score);
          scoreSuffix = '%';
          higherIsBetter = false;
        } else if (payload.duplicate_rate !== undefined && payload.duplicate_rate !== null) {
          scoreTitle = '标书重复率';
          scoreNum = Number(String(payload.duplicate_rate).replace('%', ''));
          scoreSuffix = '%';
          higherIsBetter = false;
        }

        const getScoreTone = (val: number, highGood: boolean): Tone => {
          if (highGood) return val >= 80 ? 'success' : val >= 60 ? 'warning' : 'danger';
          return val >= 70 ? 'danger' : val >= 40 ? 'warning' : 'success';
        };

        const dimensions = (
          payload.dimensions &&
          typeof payload.dimensions === 'object' &&
          !Array.isArray(payload.dimensions)
        )
          ? (payload.dimensions as Record<string, unknown>)
          : null;

        const genericPhrases = Array.isArray(payload.generic_phrases_found)
          ? payload.generic_phrases_found.map((x) => String(x)).filter(Boolean)
          : [];

        const suggestions = [
          ...(Array.isArray(payload.suggestions) ? payload.suggestions : []),
          ...(Array.isArray(payload.recommendations) ? payload.recommendations : []),
        ].map((x) => String(x)).filter(Boolean);

        // 查重专项结构
        const internalDup = (payload.internal_duplicate && typeof payload.internal_duplicate === 'object')
          ? (payload.internal_duplicate as Record<string, unknown>)
          : null;
        const internalSections = Array.isArray(internalDup?.sections)
          ? (internalDup.sections as Record<string, unknown>[])
          : [];

        const externalSim = (payload.external_similarity && typeof payload.external_similarity === 'object')
          ? (payload.external_similarity as Record<string, unknown>)
          : null;
        const externalSections = Array.isArray(externalSim?.similar_sections)
          ? (externalSim.similar_sections as Record<string, unknown>[])
          : [];

        const templateTraces = (payload.template_traces && typeof payload.template_traces === 'object')
          ? (payload.template_traces as Record<string, unknown>)
          : null;
        const templateItems = Array.isArray(templateTraces?.items)
          ? (templateTraces.items as Record<string, unknown>[])
          : [];

        const paraphrase = (payload.paraphrase_detected && typeof payload.paraphrase_detected === 'object')
          ? (payload.paraphrase_detected as Record<string, unknown>)
          : null;
        const paraphraseItems = Array.isArray(paraphrase?.items)
          ? (paraphrase.items as Record<string, unknown>[])
          : [];

        const algoScores = (payload.algorithm_scores && typeof payload.algorithm_scores === 'object')
          ? (payload.algorithm_scores as Record<string, unknown>)
          : null;

        // 其余未消费键名，以美观中文字段键值表展示
        const consumedKeys = new Set([
          'fit_score', 'composite_score', 'overall_score', 'duplicate_score', 'duplicate_rate',
          'dimensions', 'generic_phrases_found', 'suggestions', 'recommendations',
          'internal_duplicate', 'external_similarity', 'template_traces', 'paraphrase_detected', 'algorithm_scores',
          'risk_level', 'overall_risk', 'has_critical_issues', 'warnings', 'success', 'error',
          'source', 'project_id', 'bid_filename', 'tender_filename',
          'veto', 'veto_reasons', 'coverage', 'report_id', 'check_type', 'cancelled', 'method',
        ]);
        const remainingEntries = Object.entries(payload).filter(([k, v]) => !consumedKeys.has(k) && v !== undefined && v !== null && v !== '');

        const isRiskScoreType = checkType === 'riskScore' || payload.composite_score !== undefined;
        const isVetoTriggered = Boolean(payload.veto);
        const vetoReasons = Array.isArray(payload.veto_reasons)
          ? payload.veto_reasons.map((x) => humanizeCheckText(String(x))).filter(Boolean)
          : [];
        const evalCoverage = payload.coverage;
        const radarEntries = dimensions
          ? Object.entries(dimensions)
              .map(([dk, dv]) => {
                const obj = (dv && typeof dv === 'object' && !Array.isArray(dv))
                  ? (dv as Record<string, unknown>)
                  : { score: dv };
                const statusStr = String(obj.status || '').toLowerCase();
                const isNotAssessed =
                  statusStr === 'not_assessed' ||
                  obj.score === null ||
                  obj.score === undefined ||
                  Number.isNaN(Number(obj.score));
                if (isNotAssessed) return null;
                return {
                  label: DIMENSION_LABELS[dk] || translateKeyToZh(dk),
                  score: Number(obj.score),
                };
              })
              .filter((item): item is { label: string; score: number } => item !== null)
          : [];

        return (
          <div className="flex min-w-0 max-w-full flex-col gap-4">
            {/* 一票否决红色警示横幅 */}
            {isRiskScoreType && isVetoTriggered && (
              <Alert variant="danger" layout="stacked" className="gap-1.5 border-[1.5px] border-l-3">
                <AlertHeader>
                  <AlertTitle className="gap-2 text-base font-bold">
                    <XCircle className="size-5" />
                    <span>触发废标一票否决 —— 综合风险分已锁定 ≥ 80 分</span>
                  </AlertTitle>
                </AlertHeader>
                {vetoReasons.length > 0 && (
                  <ul className="mt-0.5 ml-5 text-sm leading-relaxed">
                    {vetoReasons.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                )}
              </Alert>
            )}

            {/* 综合得分纯白人因卡片 */}
            {scoreNum !== null && !Number.isNaN(scoreNum) && (() => {
              const sTone = getScoreTone(scoreNum, higherIsBetter);
              return (
                <Card
                  className="relative flex-row flex-wrap items-center gap-3 overflow-hidden p-3.5 md:gap-5 md:p-5"
                >
                  <div
                    className={cn('absolute inset-y-0 left-0 w-0.75', toneSolidBg[sTone])}
                    aria-hidden="true"
                  />
                  <div
                    className="min-w-27 rounded-lg border bg-muted/50 px-3.5 py-2.5 text-center"
                  >
                    <div className={cn('text-3xl leading-tight font-bold tabular-nums', toneText[sTone])}>
                      {scoreNum}
                      <span className="ml-0.5 text-sm font-semibold">{scoreSuffix}</span>
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {higherIsBetter
                        ? '越高越好（满分 100）'
                        : scoreSuffix === '%'
                          ? '重复度越低越好'
                          : '风险分越低越安全'}
                    </div>
                  </div>
                  {/* 手机端评分块独占一行，标题与覆盖说明徽章换到下方整行，避免徽章被卡片裁切 */}
                  <div className="min-w-0 flex-1 max-md:basis-full md:min-w-50">
                    <div className="mb-2.5 flex flex-wrap items-center gap-2">
                      <span className="text-base font-semibold text-foreground">{scoreTitle}</span>
                      <Badge variant={sTone}>{riskLabel}</Badge>
                      {evalCoverage !== undefined && evalCoverage !== null && (
                        <Badge variant="primary">
                          {formatCoverageSummary(evalCoverage)}
                        </Badge>
                      )}
                    </div>
                    <Progress
                      aria-label={scoreTitle}
                      value={Math.min(100, Math.max(0, scoreNum))}
                      tone={sTone}
                      track="muted"
                    />
                    {algoScores && Object.keys(algoScores).length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-2 text-xs text-body">
                        {Object.entries(algoScores).map(([ak, av]) => (
                          <span className="rounded-sm border bg-muted/50 px-2.5 py-1" key={ak}>
                            {translateKeyToZh(ak)}：<strong>{typeof av === 'number' ? `${Math.round(av * 100)}%` : renderScalarValue(av)}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  {isRiskScoreType && radarEntries.length >= 3 && (
                    <RiskRadarChart entries={radarEntries} />
                  )}
                </Card>
              );
            })()}

            {/* 分维度进度条明细 */}
            {dimensions && Object.keys(dimensions).length > 0 && (
              <div>
                <div className="mb-2.5 text-sm font-semibold text-foreground">分维度评分明细</div>
                <div
                  className="grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))]"
                >
                  {Object.entries(dimensions).map(([dimKey, dimVal]) => {
                    const obj = (dimVal && typeof dimVal === 'object' && !Array.isArray(dimVal))
                      ? (dimVal as Record<string, unknown>)
                      : { score: dimVal };
                    const dimStatus = String(obj.status || '').toLowerCase();
                    const isNotAssessed =
                      dimStatus === 'not_assessed' ||
                      obj.score === null ||
                      obj.score === undefined ||
                      Number.isNaN(Number(obj.score));
                    const dimScore = isNotAssessed ? 0 : Number(obj.score);
                    const dimWeight = typeof obj.weight === 'number' ? `${Math.round(obj.weight * 100)}%` : '';
                    const dimTone: Tone = isNotAssessed ? 'neutral' : getScoreTone(dimScore, !isRiskScoreType);
                    const dimTitle = DIMENSION_LABELS[dimKey] || translateKeyToZh(dimKey);
                    const dimDetail = humanizeCheckText(
                      strVal(obj, 'detail', 'description') ||
                      (isNotAssessed ? '尚未运行对应专项检查，未计入综合风险分' : ''),
                    );

                    return (
                      <Card
                        key={dimKey}
                        className={cn('gap-0 px-3.5 py-3 md:py-3', isNotAssessed ? 'bg-muted/50 opacity-85' : 'bg-card opacity-100')}
                      >
                        <div className="mb-2 flex justify-between items-center">
                          <span className="text-sm font-semibold text-foreground">
                            {dimTitle}
                            {dimWeight && <span className="ml-1.5 text-xs font-normal text-muted-foreground">权重 {dimWeight}</span>}
                          </span>
                          {isNotAssessed ? (
                            <Badge variant="neutral">未评估</Badge>
                          ) : (
                            <span className={cn('text-base font-bold tabular-nums', toneTextStrong[dimTone])}>{dimScore} 分</span>
                          )}
                        </div>
                        <Progress
                          aria-label={`${dimTitle}评分`}
                          value={isNotAssessed ? 0 : Math.min(100, Math.max(0, dimScore))}
                          tone={dimTone}
                          size="sm"
                          track="muted"
                          className={dimDetail ? 'mb-2' : 'mb-0'}
                        />
                        {dimDetail && (
                          <div className="text-xs leading-normal text-muted-foreground">{dimDetail}</div>
                        )}
                      </Card>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 命中通用套话标签 */}
            {genericPhrases.length > 0 && (
              <Alert variant="warning" layout="stacked">
                <AlertTitle>命中通用套话警告（{genericPhrases.length} 处，建议替换为项目定制表述）</AlertTitle>
                <div className="flex flex-wrap gap-1.5">
                  {genericPhrases.map((phrase, idx) => (
                    <span
                      className="rounded-full border border-warning-border bg-card px-2.5 py-1 text-xs text-warning-strong"
                      key={idx}
                    >
                      “{phrase}”
                    </span>
                  ))}
                </div>
              </Alert>
            )}

            {/* 内部重复片段列表 */}
            {internalSections.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-destructive">
                  内部重复片段（{internalSections.length} 处）
                </div>
                <Table containerClassName="max-w-full overflow-x-auto" className="max-md:min-w-160">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-32.5">位置 A</TableHead>
                      <TableHead className="w-32.5">位置 B</TableHead>
                      <TableHead className="w-22">相似度</TableHead>
                      <TableHead>重复内容预览</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {internalSections.map((sec, idx) => {
                      const sim = Number(sec.similarity ?? 0);
                      const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                      return (
                        <TableRow key={idx} tone={pct >= 70 ? 'danger' : undefined}>
                          <TableCell className="font-semibold">{strVal(sec, 'section_a') || '-'}</TableCell>
                          <TableCell className="font-semibold">{strVal(sec, 'section_b') || '-'}</TableCell>
                          <TableCell>
                            <Badge variant={pct >= 70 ? 'danger' : 'warning'}>
                              {pct}%
                            </Badge>
                          </TableCell>
                          <TableCell className="leading-normal text-body">
                            <div>{strVal(sec, 'content_preview', 'preview') || '-'}</div>
                            {renderJumpChapterButton({
                              locationClues: [strVal(sec, 'section_a'), strVal(sec, 'section_b')],
                              titleClue: strVal(sec, 'section_a'),
                              suggestion: '请改写与其他章节高度重复的片段，补充本项目专属技术参数与实施细节',
                              checkLabel: checkTypeLabel,
                            })}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}

            {/* 外部相似片段列表 */}
            {externalSections.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-warning-strong">
                  外部参考相似片段（{externalSections.length} 处）
                </div>
                <Table containerClassName="max-w-full overflow-x-auto" className="max-md:min-w-160">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-40">投标文件位置</TableHead>
                      <TableHead className="w-23">相似度</TableHead>
                      <TableHead>相似内容预览</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {externalSections.map((sec, idx) => {
                      const sim = Number(sec.similarity ?? 0);
                      const pct = sim <= 1 ? Math.round(sim * 100) : Math.round(sim);
                      return (
                        <TableRow key={idx}>
                          <TableCell className="font-semibold">{strVal(sec, 'bid_section') || '-'}</TableCell>
                          <TableCell>
                            <Badge variant={pct >= 70 ? 'danger' : 'warning'}>
                              {pct}%
                            </Badge>
                          </TableCell>
                          <TableCell className="leading-normal text-body">
                            <div>{strVal(sec, 'content_preview', 'preview') || '-'}</div>
                            {renderJumpChapterButton({
                              locationClues: [strVal(sec, 'bid_section')],
                              titleClue: strVal(sec, 'bid_section'),
                              suggestion: '请重写与外部参考高度相似的段落，确保原创性和项目定制化表述',
                              checkLabel: checkTypeLabel,
                            })}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}

            {/* 模板痕迹 & 改写检测 */}
            {templateItems.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-warning-strong">
                  模板痕迹检测（{templateItems.length} 处）
                </div>
                <div className="flex flex-col gap-2">
                  {templateItems.map((it, idx) => (
                    <div
                      className="rounded-md border border-l-3 border-l-warning bg-card px-3.5 py-2.5 text-sm"
                      key={idx}
                    >
                      <div className="font-semibold text-foreground">{strVal(it, 'content') || '-'}</div>
                      <div className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                        {strVal(it, 'location') && <span>位置：{strVal(it, 'location')}</span>}
                        {strVal(it, 'suggestion') && <span>建议：{strVal(it, 'suggestion')}</span>}
                      </div>
                      {renderJumpChapterButton({
                        locationClues: [strVal(it, 'location')],
                        titleClue: strVal(it, 'content'),
                        requirement: strVal(it, 'content'),
                        suggestion: strVal(it, 'suggestion') || '请清除模板残留痕迹并替换为本项目定制内容',
                        checkLabel: checkTypeLabel,
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {paraphraseItems.length > 0 && (
              <div>
                <div className="mb-2 text-sm font-semibold text-destructive">
                  改写抄袭嫌疑（{paraphraseItems.length} 处）
                </div>
                <div className="flex flex-col gap-2">
                  {paraphraseItems.map((it, idx) => (
                    <div
                      className="rounded-md border border-l-3 border-l-destructive bg-card px-3.5 py-2.5 text-sm leading-relaxed"
                      key={idx}
                    >
                      <div><strong>原文：</strong>{strVal(it, 'original') || '-'}</div>
                      <div className="mt-1 text-destructive"><strong>改写：</strong>{strVal(it, 'paraphrased') || '-'}</div>
                      {strVal(it, 'location') && <div className="mt-1 text-xs text-muted-foreground">位置：{strVal(it, 'location')}</div>}
                      {renderJumpChapterButton({
                        locationClues: [strVal(it, 'location')],
                        titleClue: strVal(it, 'paraphrased') || strVal(it, 'original'),
                        suggestion: '请彻底重写涉嫌洗稿/改写的段落，结合本项目具体技术指标和方案细节重新组织表达',
                        checkLabel: checkTypeLabel,
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 无重复时的清晰正面反馈 */}
            {internalDup && internalSections.length === 0 && externalSections.length === 0 && templateItems.length === 0 && paraphraseItems.length === 0 && (
              <Alert variant="success">
                <CheckCircle2 />
                <AlertDescription>未检出高相似度的内部大段重复或明显模板抄袭痕迹。</AlertDescription>
              </Alert>
            )}

            {/* 改进建议清单 */}
            {suggestions.length > 0 && (
              <Alert variant="info" layout="stacked">
                <AlertHeader>
                  <AlertTitle>
                    <Info className="size-3.5" />
                    <span>改进建议清单（{suggestions.length} 条）</span>
                  </AlertTitle>
                </AlertHeader>
                <div className="flex flex-col gap-1.5">
                  {suggestions.map((sug, idx) => (
                    <div className="flex gap-2 text-sm leading-relaxed text-body" key={idx}>
                      <span
                        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-2xs font-bold text-primary-foreground"
                      >
                        {idx + 1}
                      </span>
                      <span>{humanizeCheckText(sug)}</span>
                    </div>
                  ))}
                </div>
              </Alert>
            )}

            {/* 其余未知键值美化表 */}
            {remainingEntries.length > 0 && (
              <Table containerClassName="max-w-full overflow-x-auto">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-24 md:w-52.5">核查指标</TableHead>
                    <TableHead>结果详情</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {remainingEntries.map(([k, v]) => (
                    <TableRow key={k}>
                      <TableCell className="align-top font-semibold text-foreground">
                        {translateKeyToZh(k)}
                      </TableCell>
                      <TableCell className="leading-relaxed break-words text-body">
                        {renderScalarValue(v)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        );
      })()}
    </div>
  );
}

export default function CheckPage() {
  const { isMobile } = useResponsive();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const { currentProjectId, projects, setCurrentProject, refreshProjects } = useAppStore();
  const selectedProjectId = currentProjectId || '';
  const selectedProjectIdRef = useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;
  const selectedProject = projects.find((p) => p.id === selectedProjectId) || null;
  const workflowState = getProjectWorkflowState(selectedProject);
  const generateStepAccess = workflowState.getStep(2);
  const exportStepAccess = workflowState.getStep(3);

  const initialMode: CheckMode = (() => {
    const urlMode = searchParams.get('mode');
    if (urlMode === 'project' || urlMode === 'upload') return urlMode;
    if (searchParams.get('projectId')) return 'project';
    const stored = readStoredCheckMode();
    if (stored) return stored;
    return selectedProjectId ? 'project' : 'upload';
  })();

  const [checkMode, setCheckMode] = useState<CheckMode>(initialMode);
  const userPickedUploadRef = useRef(searchParams.get('mode') === 'upload');
  const [loading, setLoading] = useState(false);
  const [taskProgress, setTaskProgress] = useState<{
    taskId: string;
    taskType?: string;
    checkType?: CheckType;
    title: string;
    progress: number;
    message: string;
    elapsed: number;
  } | null>(null);
  const [cancellingTask, setCancellingTask] = useState(false);
  const pollRunTokenRef = useRef(0);
  const reportsSeqRef = useRef(0);
  const resultsSectionRef = useRef<HTMLElement>(null);
  const [selfcheckBusy, setSelfcheckBusy] = useState(false);
  const [reportExportMsg, setReportExportMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, unknown> | null>(null);
  const [resultCheckType, setResultCheckType] = useState<CheckType>('fullCheck');
  const [reportMeta, setReportMeta] = useState<ReportMetaBanner | null>(null);
  const [loadingReportId, setLoadingReportId] = useState<string | null>(null);
  const [fullCheckFilter, setFullCheckFilter] = useState<'all' | 'risk' | 'skipped'>('all');
  const [expandedChecks, setExpandedChecks] = useState<Record<string, boolean>>({});
  const [showSpecialistGrid, setShowSpecialistGrid] = useState(false);
  const [setupCollapsed, setSetupCollapsed] = useState(false);
  const [showHistoryTable, setShowHistoryTable] = useState(false);
  const [error, setError] = useState<string>('');
  // 任务失败时后端可能带回 Python 堆栈与服务器路径：界面只显示可读摘要，原文留在控制台
  const errorSummary = useMemo(() => summarizeErrorText(error), [error]);
  const [notice, setNotice] = useState<string>('');
  const [reportsLoadError, setReportsLoadError] = useState<string>('');
  const [activeCheck, setActiveCheck] = useState<CheckType>('fullCheck');
  const [reports, setReports] = useState<Array<{ id: string; type: string; risk_level: string; created_at: string }>>([]);

  const [bidFile, setBidFile] = useState<File | null>(null);
  const [tenderFile, setTenderFile] = useState<File | null>(null);
  const [dragOverZone, setDragOverZone] = useState<'bid' | 'tender' | null>(null);
  const [uploadFileHints, setUploadFileHints] = useState<{ bidFileName?: string | null; tenderFileName?: string | null }>({});
  const bidFileRef = useRef<HTMLInputElement>(null);
  const tenderFileRef = useRef<HTMLInputElement>(null);

  // 项目模式：上传外部成稿的投标文件（type=bid 落库）与显式定稿来源切换（A1）
  const [projectBidFile, setProjectBidFile] = useState<File | null>(null);
  const [bidUploading, setBidUploading] = useState(false);
  const [bidClearing, setBidClearing] = useState(false);
  const [bidUploadMsg, setBidUploadMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [bidSourceInfo, setBidSourceInfo] = useState<BidSourceStatusResponse | null>(null);
  const [bidSourceLoading, setBidSourceLoading] = useState(false);
  const [bidSourceSwitching, setBidSourceSwitching] = useState(false);
  // 删除已上传定稿属于破坏性操作，先行内二次确认
  const [confirmClearBid, setConfirmClearBid] = useState(false);
  const projectBidFileRef = useRef<HTMLInputElement>(null);
  // 报告导出下拉菜单（受控，同一时间只打开一个；开始导出或切换项目时收起）；值为菜单标识，如 current:<id>、history:<id>
  const [openExportMenu, setOpenExportMenu] = useState<string | null>(null);

  // C6：外部上传多轮复检会话与前后轮消缺对比状态（项目与外部模式共用消缺对比横幅）
  const [uploadSessionId, setUploadSessionId] = useState<string | null>(null);
  const [uploadSessionTenderName, setUploadSessionTenderName] = useState<string | null>(null);
  const [uploadHasTender, setUploadHasTender] = useState<boolean>(false);
  const [uploadRounds, setUploadRounds] = useState<UploadCheckRound[]>([]);
  const uploadRoundsRef = useRef<UploadCheckRound[]>([]);
  uploadRoundsRef.current = uploadRounds;
  const [activeUploadRoundNo, setActiveUploadRoundNo] = useState<number | null>(null);
  const [recheckBidFile, setRecheckBidFile] = useState<File | null>(null);
  const [recheckTenderFile, setRecheckTenderFile] = useState<File | null>(null);
  const [showReplaceRecheckTender, setShowReplaceRecheckTender] = useState<boolean>(false);
  const [recheckSelectedChecks, setRecheckSelectedChecks] = useState<CheckType[]>([]);
  const [showCustomRecheckPicker, setShowCustomRecheckPicker] = useState<boolean>(false);
  const recheckBidFileRef = useRef<HTMLInputElement>(null);
  const recheckTenderFileRef = useRef<HTMLInputElement>(null);
  const [projectComparison, setProjectComparison] = useState<RevisionComparison | null>(null);
  const [showComparisonDetails, setShowComparisonDetails] = useState<boolean>(false);
  const [projectChapters, setProjectChapters] = useState<ProjectChapterRef[]>([]);

  useEffect(() => {
    if (checkMode !== 'project' || !selectedProjectId) {
      setProjectChapters([]);
      return;
    }
    const targetPid = selectedProjectId;
    let cancelled = false;
    generateApi
      .listChapters(targetPid)
      .then((res) => {
        if (cancelled || selectedProjectIdRef.current !== targetPid) return;
        const list = Array.isArray(res.data?.chapters) ? res.data.chapters : [];
        setProjectChapters(
          list.map((ch) => {
            const rawSubs = (ch as unknown as { subsections?: Array<{ sub_node_id?: string; title?: string }> }).subsections;
            return {
              id: String(ch.id),
              title: String(ch.title || ''),
              subsections: Array.isArray(rawSubs)
                ? rawSubs
                    .filter((s) => s && typeof s.sub_node_id === 'string' && s.sub_node_id)
                    .map((s) => ({
                      sub_node_id: String(s.sub_node_id),
                      title: String(s.title || ''),
                    }))
                : undefined,
            };
          }),
        );
      })
      .catch(() => {
        if (!cancelled && selectedProjectIdRef.current === targetPid) {
          setProjectChapters([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [checkMode, selectedProjectId]);

  const activeResultBidSource = extractBidSourceSnapshot(results);
  const canJumpToProjectChapter =
    checkMode === 'project' &&
    Boolean(selectedProjectId) &&
    generateStepAccess.unlocked &&
    (activeResultBidSource?.source === 'chapters' ||
      bidSourceInfo?.effective?.source === 'chapters' ||
      projectChapters.length > 0);

  const handleJumpToChapterFromCheckItem = (input: CheckItemJumpInput) => {
    if (!selectedProjectId || !generateStepAccess.unlocked) return;
    setCurrentProject(selectedProjectId);
    navigate(buildCheckItemJumpRoute(input, projectChapters));
  };

  const snapshotKey =
    checkMode === 'project'
      ? (selectedProjectId ? `check:project:${selectedProjectId}` : '')
      : 'check:upload';
  const currentSnapshot = useTaskStore((s) =>
    snapshotKey ? (s.pageSnapshots[snapshotKey] as CheckPageSnapshot | undefined) : undefined,
  );
  const lastSyncedBgCompletedRef = useRef<number>(0);

  const isBgSingleCheckRunning = Boolean(
    currentSnapshot?.singleCheckLoading &&
    Date.now() - (currentSnapshot.singleCheckStartedAt || 0) < 310_000,
  );

  const isProjectContextStale = (reqProjectId: string, runToken: number): boolean =>
    pollRunTokenRef.current !== runToken || selectedProjectIdRef.current !== reqProjectId;

  const persistSnapshot = (key: string, patch: Partial<CheckPageSnapshot>) => {
    if (!key) return;
    useTaskStore.getState().setPageSnapshot(key, patch);
  };

  const applyUploadRoundResult = (
    resultObj: Record<string, unknown>,
    checkType: CheckType,
    hints?: {
      sessionId?: string | null;
      bidFilename?: string | null;
      tenderFilename?: string | null;
      resetRounds?: boolean;
    },
  ): {
    nextRounds: UploadCheckRound[];
    nextRound: UploadCheckRound;
    resolvedSessionId: string | null;
    resolvedTenderName: string | null;
    hasTender: boolean;
  } => {
    const resolvedSessionId =
      typeof resultObj.session_id === 'string' && resultObj.session_id.trim()
        ? resultObj.session_id.trim()
        : (hints?.sessionId ?? uploadSessionId ?? null);
    const resolvedTenderName =
      typeof resultObj.tender_filename === 'string' && resultObj.tender_filename.trim()
        ? resultObj.tender_filename.trim()
        : (hints?.tenderFilename ?? uploadSessionTenderName ?? null);
    const hasTender = Boolean(
      resolvedTenderName ||
      resultObj.tender_reused === true ||
      tenderFile ||
      recheckTenderFile ||
      uploadHasTender,
    );
    const existingRounds = hints?.resetRounds ? [] : uploadRoundsRef.current;
    const nextRound = buildUploadRoundRecordFromResult(resultObj, {
      checkType,
      bidFilename: hints?.bidFilename ?? bidFile?.name ?? uploadFileHints.bidFileName ?? null,
      tenderFilename: resolvedTenderName,
      existingRounds,
    });
    const nextRounds = appendUploadRoundRecord(existingRounds, nextRound);
    uploadRoundsRef.current = nextRounds;
    setUploadSessionId(resolvedSessionId);
    setUploadSessionTenderName(resolvedTenderName);
    setUploadHasTender(hasTender);
    setUploadRounds(nextRounds);
    setActiveUploadRoundNo(nextRound.roundNo);
    const defaultSel = resolveDefaultRecheckSelection(nextRound);
    setRecheckSelectedChecks(defaultSel);
    setShowComparisonDetails(false);
    return { nextRounds, nextRound, resolvedSessionId, resolvedTenderName, hasTender };
  };

  const loadProjectComparison = async (targetProjectId: string) => {
    const pid = targetProjectId.trim();
    if (!pid) {
      setProjectComparison(null);
      return;
    }
    try {
      const res = await fetchProjectCheckCompareApi(pid);
      if (selectedProjectIdRef.current !== pid) return;
      setProjectComparison(normalizeRevisionComparison(res.data));
    } catch {
      if (selectedProjectIdRef.current !== pid) return;
      setProjectComparison(null);
    }
  };

  const handleSelectUploadRound = (roundNo: number) => {
    const found = uploadRounds.find((r) => r.roundNo === roundNo);
    if (!found) return;
    setActiveUploadRoundNo(found.roundNo);
    setResultCheckType(found.checkType);
    setResults(found.results);
    const typeLabel =
      found.scope === 'targeted_recheck'
        ? `第 ${found.roundNo} 轮定向复检（${found.checkTypes.length} 项）`
        : found.scope === 'full_check'
          ? `第 ${found.roundNo} 轮全面体检`
          : `第 ${found.roundNo} 轮 · ${getReportTypeLabel(found.checkType)}`;
    setReportMeta({
      typeLabel,
      createdAt: found.createdAt,
      source: 'history_click',
    });
    setFullCheckFilter('all');
    setExpandedChecks({});
    persistSnapshot('check:upload', {
      results: found.results,
      resultCheckType: found.checkType,
      activeUploadRoundNo: found.roundNo,
      reportMeta: { typeLabel, createdAt: found.createdAt, source: 'history_click' },
    });
  };

  const handleSelectActiveCheck = (nextCheck: CheckType) => {
    setActiveCheck(nextCheck);
    if (snapshotKey) {
      persistSnapshot(snapshotKey, { activeCheck: nextCheck });
    }
  };

  const handleSetBidFile = (f: File | null) => {
    setBidFile(f);
    const nextName = f ? f.name : null;
    setUploadFileHints((prev) => ({ ...prev, bidFileName: nextName }));
    persistSnapshot('check:upload', { bidFileName: nextName });
  };

  const handleSetTenderFile = (f: File | null) => {
    setTenderFile(f);
    const nextName = f ? f.name : null;
    setUploadFileHints((prev) => ({ ...prev, tenderFileName: nextName }));
    persistSnapshot('check:upload', { tenderFileName: nextName });
  };

  useEffect(() => {
    const urlMode = searchParams.get('mode');
    const urlProjectId = searchParams.get('projectId');
    if (urlMode === 'project' || urlMode === 'upload') {
      userPickedUploadRef.current = urlMode === 'upload';
      setCheckMode(urlMode);
      writeStoredCheckMode(urlMode);
    } else if (urlProjectId) {
      userPickedUploadRef.current = false;
      setCheckMode('project');
      writeStoredCheckMode('project');
    }
    const urlCheckType = searchParams.get('checkType');
    const validCheckTypes = new Set<string>([
      'fullCheck',
      'compliance',
      'disqualification',
      'qualification',
      'pricing',
      'fitScore',
      'selfcheck',
      'deposit',
      'signature',
      'validity',
      'consistency',
      'duplicate',
      'mandatoryReq',
      'docIntegrity',
      'aiTextCheck',
      'riskScore',
      'crossCheck',
      'sampleReport',
      'jointBid',
      'ebidSubmit',
      'pricingLogic',
    ]);
    if (urlCheckType && validCheckTypes.has(urlCheckType)) {
      setActiveCheck(urlCheckType as CheckType);
    }
    if (urlProjectId) {
      setCurrentProject(urlProjectId);
      const cleaned = new URLSearchParams(searchParams);
      cleaned.delete('projectId');
      setSearchParams(cleaned, { replace: true });
    }
  }, [searchParams, setCurrentProject, setSearchParams]);

  const handleSelectMode = (nextMode: CheckMode) => {
    userPickedUploadRef.current = nextMode === 'upload';
    writeStoredCheckMode(nextMode);
    setCheckMode(nextMode);
    setError('');
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('mode', nextMode);
    nextParams.delete('projectId');
    setSearchParams(nextParams, { replace: true });
  };

  const checkOptions: CheckOption[] = [
    { key: 'fullCheck', label: '全面体检', description: '一次执行 15 项核心审查，并自动汇总 20 项废标自查清单与 5 维综合风险评分' },
    { key: 'compliance', label: '合规性检查', description: '逐条核对招标文件硬性要求响应情况' },
    { key: 'disqualification', label: '废标项检查', description: '排查否决投标与废标红线条款响应' },
    { key: 'mandatoryReq', label: '★▲参数对照', description: '★ 强制 / ▲ 重要技术参数逐条对照' },
    { key: 'qualification', label: '资质核查', description: '证书有效期、主体名称与三证合一校验' },
    { key: 'deposit', label: '保证金核查', description: '金额、缴纳形式、到账时间与保函有效期' },
    { key: 'signature', label: '签章核查', description: '法人签字、公章、骑缝章与 CA 要求' },
    { key: 'validity', label: '有效期核查', description: '投标有效期、保函、资质与 CA 期限' },
    { key: 'pricing', label: '报价核查', description: '最高限价、算术验算、大小写与安全区间' },
    { key: 'consistency', label: '一致性校验', description: '跨章节工期、金额、人员与企业信息核对' },
    { key: 'duplicate', label: '标书查重', description: '内部重复片段、模板痕迹与改写排查' },
    { key: 'docIntegrity', label: '文件完整性', description: '正副本份数、密封、页码连续性与附件清单' },
    { key: 'fitScore', label: '贴合度评分', description: '方案针对性、评分覆盖度与通用套话识别' },
    { key: 'selfcheck', label: '废标自查清单', description: '20 项交标前自动检查与线下人工核销清单' },
    { key: 'crossCheck', label: '评分项交叉比对', description: '招标打分细则与标书正文逐项核对' },
    { key: 'aiTextCheck', label: '文本质量检查', description: '错别字、标点规范与实体名称前后一致' },
    { key: 'riskScore', label: '综合风险评分', description: '5 大业务风控维度加权评分与一票否决排查' },
    { key: 'sampleReport', label: '样品与检测报告', description: '检测机构 CMA/CNAS 资质与报告缺漏核查' },
    { key: 'jointBid', label: '联合投标协议', description: '联合体牵头方分工与各方签章核查' },
    { key: 'ebidSubmit', label: '电子投标提交', description: '电子标格式规范与电子签章完整性核查' },
    { key: 'pricingLogic', label: '报价逻辑闭环', description: '单价×数量算术闭环、人天与成本分摊核验' },
  ];

  useEffect(() => {
    return () => {
      pollRunTokenRef.current += 1;
      reportsSeqRef.current += 1;
    };
  }, []);

  // 当切回页面后，在后台继续运行的单项同步检查完成或失败并写入 snapshot 时，实时回显结果或报错
  useEffect(() => {
    const bgTs = currentSnapshot?.bgCompletedAt || 0;
    if (!bgTs || bgTs === lastSyncedBgCompletedRef.current) return;
    lastSyncedBgCompletedRef.current = bgTs;
    if (currentSnapshot?.results) {
      setError('');
      setResultCheckType(currentSnapshot.resultCheckType || 'fullCheck');
      setResults(currentSnapshot.results);
      setReportMeta(currentSnapshot.reportMeta || null);
      if (checkMode === 'project' && selectedProjectId) {
        void loadReports(selectedProjectId);
      }
    } else if (currentSnapshot?.error) {
      setResults(null);
      setReportMeta(null);
      setError(currentSnapshot.error);
      if (snapshotKey) {
        persistSnapshot(snapshotKey, { error: null });
      }
    }
  }, [currentSnapshot?.bgCompletedAt]);

  const handleCancelCheckTask = async () => {
    if (!taskProgress?.taskId || cancellingTask) return;
    const cancelId = taskProgress.taskId;
    const cancelTitle = taskProgress.title || '检查任务';
    const reqProjectId = checkMode === 'project' ? selectedProjectId : '';
    setCancellingTask(true);
    try {
      await tasksApi.cancel(cancelId);
      useTaskStore.getState().markTaskConsumed(cancelId);
      pollRunTokenRef.current += 1;
      setTaskProgress(null);
      setLoading(false);
      setSelfcheckBusy(false);
      setError('');
      setNotice(`${cancelTitle}已取消，如需审查可随时重新发起。`);
      void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
    } catch (e: unknown) {
      setError(getApiErrorMessage(e, '取消检查任务失败'));
    } finally {
      setCancellingTask(false);
    }
  };

  const pollCheckTask = async (
    taskId: string,
    checkType: CheckType,
    runToken: number,
    reqProjectId: string,
    options?: {
      initialTask?: BackgroundTaskResponse | null;
      immediateFirstPoll?: boolean;
      taskType?: string;
      title?: string;
    },
  ): Promise<void> => {
    const initialTask = options?.initialTask;
    const resolvedTitle = options?.title || resolveTaskTitle(initialTask, checkType);
    const resolvedTaskType = options?.taskType || initialTask?.task_type;
    if (initialTask) {
      setTaskProgress({
        taskId,
        taskType: resolvedTaskType,
        checkType,
        title: resolvedTitle,
        progress: toProgressPct(initialTask.progress),
        message: String(initialTask.progress_message || `正在执行${resolvedTitle}...`),
        elapsed: Math.round(Number(initialTask.elapsed_seconds ?? 0)),
      });
    } else {
      setTaskProgress({
        taskId,
        taskType: resolvedTaskType,
        checkType,
        title: resolvedTitle,
        progress: 5,
        message: `${resolvedTitle}后台任务已启动...`,
        elapsed: 0,
      });
    }

    const targetSnapshotKey = reqProjectId ? `check:project:${reqProjectId}` : 'check:upload';
    const maxPolls = 450;
    const MAX_POLL_ERRORS = 5;
    let pollErrorCount = 0;

    for (let i = 0; i < maxPolls; i++) {
      if (pollRunTokenRef.current !== runToken) return;
      if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
      if (i > 0 || !options?.immediateFirstPoll) {
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (pollRunTokenRef.current !== runToken) return;
      if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
      try {
        const statusRes = await checkApi.getTask(taskId);
        if (pollRunTokenRef.current !== runToken) return;
        if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
        pollErrorCount = 0;
        const t = statusRes.data;
        const liveTitle = resolveTaskTitle(t, checkType) || resolvedTitle;
        setTaskProgress({
          taskId,
          taskType: t.task_type || resolvedTaskType,
          checkType,
          title: liveTitle,
          progress: toProgressPct(t.progress),
          message: String(t.progress_message || `正在执行${liveTitle}...`),
          elapsed: Math.round(Number(t.elapsed_seconds ?? 0)),
        });
        if (t.status === 'completed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          const resultObj = (t.result as Record<string, unknown>) || {};
          setTaskProgress(null);
          if (resultObj.cancelled === true) {
            setError('');
            setNotice(`${liveTitle}已取消，如需审查可随时重新发起。`);
            void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
            return;
          }
          if (
            resultObj.success === false &&
            typeof resultObj.error === 'string' &&
            resultObj.error.trim() &&
            (!resultObj.data || (typeof resultObj.data === 'object' && Object.keys(resultObj.data as object).length === 0))
          ) {
            setNotice('');
            setError(resultObj.error.trim());
            void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
            return;
          }
          const resolvedReportId = extractReportId(
            resultObj,
            (t as unknown as { report_id?: string | null }).report_id,
          );
          const effectiveViewType: CheckType =
            resultObj.scope === 'targeted_recheck' || resultObj.scope === 'full_check'
              ? 'fullCheck'
              : checkType;
          const resolvedRoundNo = Number(resultObj.round_no);
          const typeLabel =
            resultObj.scope === 'targeted_recheck'
              ? `第 ${Number.isInteger(resolvedRoundNo) && resolvedRoundNo > 0 ? resolvedRoundNo : uploadRoundsRef.current.length + 1} 轮定向复检`
              : !reqProjectId && Number.isInteger(resolvedRoundNo) && resolvedRoundNo > 0
                ? `第 ${resolvedRoundNo} 轮 · ${getReportTypeLabel(effectiveViewType)}`
                : getReportTypeLabel(effectiveViewType);
          const metaBanner: ReportMetaBanner = {
            reportId: resolvedReportId,
            typeLabel,
            createdAt: new Date().toISOString(),
            source: 'live',
          };
          setNotice('');
          setError('');
          setResultCheckType(effectiveViewType);
          setResults(resultObj);
          setReportMeta(metaBanner);
          let uploadPatch: Partial<CheckPageSnapshot> = {};
          if (!reqProjectId) {
            const resolvedBidName =
              typeof resultObj.bid_filename === 'string'
                ? resultObj.bid_filename
                : typeof t.meta?.bid_filename === 'string'
                  ? t.meta.bid_filename
                  : undefined;
            const resolvedTenderName =
              typeof resultObj.tender_filename === 'string'
                ? resultObj.tender_filename
                : typeof t.meta?.tender_filename === 'string'
                  ? t.meta.tender_filename
                  : undefined;
            const metaSessionId =
              typeof resultObj.session_id === 'string'
                ? resultObj.session_id
                : typeof t.meta?.session_id === 'string'
                  ? t.meta.session_id
                  : null;
            const roundUpdate = applyUploadRoundResult(resultObj, effectiveViewType, {
              sessionId: metaSessionId,
              bidFilename: resolvedBidName ?? null,
              tenderFilename: resolvedTenderName ?? null,
            });
            uploadPatch = {
              bidFileName: resolvedBidName,
              tenderFileName: resolvedTenderName,
              uploadSessionId: roundUpdate.resolvedSessionId,
              uploadSessionTenderName: roundUpdate.resolvedTenderName,
              uploadHasTender: roundUpdate.hasTender,
              uploadRounds: roundUpdate.nextRounds,
              activeUploadRoundNo: roundUpdate.nextRound.roundNo,
            };
            if (resolvedBidName || resolvedTenderName) {
              setUploadFileHints((prev) => ({
                bidFileName: resolvedBidName ?? prev.bidFileName,
                tenderFileName: resolvedTenderName ?? prev.tenderFileName,
              }));
            }
          }
          persistSnapshot(targetSnapshotKey, {
            results: resultObj,
            resultCheckType: effectiveViewType,
            activeCheck: effectiveViewType,
            reportMeta: metaBanner,
            singleCheckLoading: false,
            error: null,
            ...uploadPatch,
          });
          if (reqProjectId) {
            void loadReports(reqProjectId);
            void loadProjectComparison(reqProjectId);
            void refreshProjects().catch(() => undefined);
          }
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
        if (t.status === 'cancelled') {
          useTaskStore.getState().markTaskConsumed(taskId);
          setTaskProgress(null);
          setError('');
          setNotice(t.error || `${liveTitle}已取消，如需审查可随时重新发起。`);
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
        if (t.status === 'failed') {
          useTaskStore.getState().markTaskConsumed(taskId);
          setTaskProgress(null);
          setNotice('');
          setError(t.error || `${liveTitle}执行失败`);
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
      } catch (err: unknown) {
        if (pollRunTokenRef.current !== runToken) return;
        if (reqProjectId && selectedProjectIdRef.current !== reqProjectId) return;
        const status = (err as { response?: { status?: number } })?.response?.status;
        if (status === 401) {
          setTaskProgress(null);
          setLoading(false);
          setSelfcheckBusy(false);
          setNotice('');
          setError('登录状态已失效，请重新登录后查看检查任务。');
          return;
        }
        if (status === 403) {
          setTaskProgress(null);
          setLoading(false);
          setSelfcheckBusy(false);
          setNotice('');
          setError(getApiErrorMessage(err, '无权查看该检查任务进度，请确认账号权限或切换项目。'));
          return;
        }
        if (status === 404) {
          useTaskStore.getState().markTaskConsumed(taskId);
          setTaskProgress(null);
          setLoading(false);
          setSelfcheckBusy(false);
          setNotice('');
          setError('检查任务不存在或已过期（可能因服务重启），请刷新历史报告或重新发起检查。');
          void useTaskStore.getState().syncTasks(reqProjectId || undefined).catch(() => undefined);
          return;
        }
        pollErrorCount += 1;
        if (pollErrorCount > MAX_POLL_ERRORS) {
          setTaskProgress(null);
          setLoading(false);
          setSelfcheckBusy(false);
          setNotice('');
          const detailMsg = getApiErrorMessage(err, '网络或服务异常');
          setError(`${resolvedTitle}进度查询异常超过 ${MAX_POLL_ERRORS} 次（${detailMsg}），已停止轮询。请确认服务正常后重新发起检查或刷新历史报告。`);
          return;
        }
      }
    }
    if (pollRunTokenRef.current === runToken && (!reqProjectId || selectedProjectIdRef.current === reqProjectId)) {
      setTaskProgress(null);
      setLoading(false);
      setSelfcheckBusy(false);
      setError(`${resolvedTitle}等待超时，请稍后刷新历史报告或重新发起检查`);
    }
  };

  const handleProjectCheck = async () => {
    if (!selectedProjectId) return;
    const runToken = ++pollRunTokenRef.current;
    const reqProjectId = selectedProjectId;
    const reqCheckType = activeCheck;
    const targetSnapshotKey = `check:project:${reqProjectId}`;
    const checkLabel = checkOptions.find((o) => o.key === reqCheckType)?.label || getReportTypeLabel(reqCheckType);

    setLoading(true);
    setError('');
    setNotice('');
    setReportExportMsg(null);
    setResults(null);
    setReportMeta(null);
    setTaskProgress(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    persistSnapshot(targetSnapshotKey, {
      activeCheck: reqCheckType,
      results: null,
      reportMeta: null,
      error: null,
      singleCheckLoading: false,
    });

    try {
      const asyncOpt = { asyncMode: true };
      let res;
      switch (reqCheckType) {
        case 'compliance': res = await checkApi.compliance(reqProjectId, asyncOpt); break;
        case 'disqualification': res = await checkApi.disqualification(reqProjectId, asyncOpt); break;
        case 'qualification': res = await checkApi.qualification(reqProjectId, asyncOpt); break;
        case 'pricing': res = await checkApi.pricing(reqProjectId, asyncOpt); break;
        case 'fitScore': res = await checkApi.fitScore(reqProjectId, asyncOpt); break;
        case 'selfcheck': res = await checkApi.selfcheck(reqProjectId, {}, asyncOpt); break;
        case 'deposit': res = await checkApi.deposit(reqProjectId, asyncOpt); break;
        case 'signature': res = await checkApi.signature(reqProjectId, asyncOpt); break;
        case 'validity': res = await checkApi.validity(reqProjectId, asyncOpt); break;
        case 'consistency': res = await checkApi.consistency(reqProjectId, asyncOpt); break;
        case 'duplicate': res = await checkApi.duplicate(reqProjectId, asyncOpt); break;
        case 'mandatoryReq': res = await checkApi.mandatoryReq(reqProjectId, asyncOpt); break;
        case 'docIntegrity': res = await checkApi.docIntegrity(reqProjectId, asyncOpt); break;
        case 'aiTextCheck': res = await checkApi.aiTextCheck(reqProjectId, asyncOpt); break;
        case 'riskScore': res = await checkApi.riskScore(reqProjectId, asyncOpt); break;
        case 'crossCheck': res = await checkApi.crossCheck(reqProjectId, asyncOpt); break;
        case 'sampleReport': res = await checkApi.sampleReport(reqProjectId, asyncOpt); break;
        case 'jointBid': res = await checkApi.jointBid(reqProjectId, asyncOpt); break;
        case 'ebidSubmit': res = await checkApi.ebidSubmit(reqProjectId, asyncOpt); break;
        case 'pricingLogic': res = await checkApi.pricingLogic(reqProjectId, asyncOpt); break;
        case 'fullCheck':
        default: res = await checkApi.fullCheck(reqProjectId); break;
      }
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        const resolvedTaskType =
          typeof dataObj.task_type === 'string' && dataObj.task_type
            ? dataObj.task_type
            : reqCheckType === 'fullCheck'
              ? 'full_check'
              : 'single_check';
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: resolvedTaskType,
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: reqProjectId,
          meta: { mode: 'project', check_type: reqCheckType, label: checkLabel },
        });
        if (isProjectContextStale(reqProjectId, runToken)) return;
        await pollCheckTask(dataObj.task_id, reqCheckType, runToken, reqProjectId, {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: resolvedTaskType,
          title: checkLabel,
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          reportId: extractReportId(dataObj),
          typeLabel: checkLabel,
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = isProjectContextStale(reqProjectId, runToken);
        persistSnapshot(targetSnapshotKey, {
          results: dataObj,
          resultCheckType: reqCheckType,
          activeCheck: reqCheckType,
          reportMeta: metaBanner,
          error: null,
          singleCheckLoading: false,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        void refreshProjects().catch(() => undefined);
        if (!stale) {
          setResultCheckType(reqCheckType);
          setResults(dataObj);
          setReportMeta(metaBanner);
          void loadReports(reqProjectId);
          void loadProjectComparison(reqProjectId);
        }
      }
    } catch (e: unknown) {
      const errMsg = getApiErrorMessage(e, '检查失败');
      const status = (e as { response?: { status?: number } })?.response?.status;
      if (status === 409 && !isProjectContextStale(reqProjectId, runToken)) {
        void loadBidSource(reqProjectId);
      }
      const stale = isProjectContextStale(reqProjectId, runToken);
      if (stale) {
        persistSnapshot(targetSnapshotKey, {
          singleCheckLoading: false,
          results: null,
          reportMeta: null,
          error: errMsg,
          bgCompletedAt: Date.now(),
        });
      } else {
        setError(errMsg);
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setLoading(false);
      }
    }
  };

  const handleUploadCheck = async () => {
    if (!bidFile) {
      setError('请先上传投标文件');
      return;
    }
    if (needsTenderCheck(activeCheck) && !tenderFile) {
      const label = checkOptions.find((o) => o.key === activeCheck)?.label || getReportTypeLabel(activeCheck);
      setError(`「${label}」需同时上传招标文件，请补充招标文件，或改选「全面体检」/ 一致性校验 / 标书查重 / 文本质量检查`);
      return;
    }
    const runToken = ++pollRunTokenRef.current;
    const reqCheckType = activeCheck;
    const reqBidFile = bidFile;
    const reqTenderFile = tenderFile;
    const checkLabel = checkOptions.find((o) => o.key === reqCheckType)?.label || getReportTypeLabel(reqCheckType);

    setLoading(true);
    setError('');
    setNotice('');
    setReportExportMsg(null);
    setResults(null);
    setReportMeta(null);
    setTaskProgress(null);
    setExpandedChecks({});
    setFullCheckFilter('all');
    // 发起全新的外部首轮上传审查时重置上一会话轮次记录
    uploadRoundsRef.current = [];
    setUploadSessionId(null);
    setUploadSessionTenderName(reqTenderFile?.name || null);
    setUploadHasTender(Boolean(reqTenderFile));
    setUploadRounds([]);
    setActiveUploadRoundNo(null);
    setRecheckBidFile(null);
    setRecheckTenderFile(null);
    setShowReplaceRecheckTender(false);
    setRecheckSelectedChecks([]);
    setShowCustomRecheckPicker(false);
    persistSnapshot('check:upload', {
      activeCheck: reqCheckType,
      results: null,
      reportMeta: null,
      error: null,
      singleCheckLoading: false,
      bidFileName: reqBidFile.name,
      tenderFileName: reqTenderFile?.name || null,
      uploadSessionId: null,
      uploadSessionTenderName: reqTenderFile?.name || null,
      uploadHasTender: Boolean(reqTenderFile),
      uploadRounds: [],
      activeUploadRoundNo: null,
    });

    try {
      // 外部标书对比模式与站内项目严格隔离，固定传 undefined，防止污染当前项目的 bid 文档与检查报告
      const res = await checkApi.uploadCheck(reqBidFile, reqTenderFile, reqCheckType, undefined, { asyncMode: true });
      const dataObj = res.data as Record<string, unknown>;
      const initialSessionId = typeof dataObj?.session_id === 'string' ? dataObj.session_id : null;
      if (initialSessionId) {
        setUploadSessionId(initialSessionId);
        persistSnapshot('check:upload', {
          uploadSessionId: initialSessionId,
          uploadSessionTenderName: reqTenderFile?.name || null,
          uploadHasTender: Boolean(reqTenderFile),
        });
      }
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        const resolvedTaskType =
          typeof dataObj.task_type === 'string' && dataObj.task_type
            ? dataObj.task_type
            : reqCheckType === 'fullCheck'
              ? 'upload_full_check'
              : 'upload_single_check';
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: resolvedTaskType,
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: null,
          meta: {
            mode: 'upload',
            check_type: reqCheckType,
            label: checkLabel,
            session_id: initialSessionId,
            bid_filename:
              typeof dataObj.bid_filename === 'string' ? dataObj.bid_filename : reqBidFile.name,
            tender_filename:
              typeof dataObj.tender_filename === 'string'
                ? dataObj.tender_filename
                : reqTenderFile?.name || null,
          },
        });
        if (pollRunTokenRef.current !== runToken) return;
        await pollCheckTask(dataObj.task_id, reqCheckType, runToken, '', {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: resolvedTaskType,
          title: checkLabel,
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          reportId: extractReportId(dataObj),
          typeLabel: `第 1 轮 · ${checkLabel}`,
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = pollRunTokenRef.current !== runToken;
        const roundUpdate = applyUploadRoundResult(dataObj, reqCheckType, {
          sessionId: initialSessionId,
          bidFilename:
            typeof dataObj?.bid_filename === 'string' ? dataObj.bid_filename : reqBidFile.name,
          tenderFilename:
            typeof dataObj?.tender_filename === 'string'
              ? dataObj.tender_filename
              : reqTenderFile?.name || null,
          resetRounds: true,
        });
        persistSnapshot('check:upload', {
          results: dataObj,
          resultCheckType: reqCheckType,
          activeCheck: reqCheckType,
          reportMeta: metaBanner,
          error: null,
          bidFileName:
            typeof dataObj?.bid_filename === 'string' ? dataObj.bid_filename : reqBidFile.name,
          tenderFileName:
            typeof dataObj?.tender_filename === 'string'
              ? dataObj.tender_filename
              : reqTenderFile?.name || null,
          uploadSessionId: roundUpdate.resolvedSessionId,
          uploadSessionTenderName: roundUpdate.resolvedTenderName,
          uploadHasTender: roundUpdate.hasTender,
          uploadRounds: roundUpdate.nextRounds,
          activeUploadRoundNo: roundUpdate.nextRound.roundNo,
          singleCheckLoading: false,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        if (!stale) {
          setResultCheckType(reqCheckType);
          setResults(dataObj);
          setReportMeta(metaBanner);
        }
      }
    } catch (e: unknown) {
      const errMsg = getApiErrorMessage(e, '检查失败');
      const stale = pollRunTokenRef.current !== runToken;
      if (stale) {
        persistSnapshot('check:upload', {
          singleCheckLoading: false,
          results: null,
          reportMeta: null,
          error: errMsg,
          bgCompletedAt: Date.now(),
        });
      } else {
        setError(errMsg);
      }
    } finally {
      if (pollRunTokenRef.current === runToken) {
        setLoading(false);
      }
    }
  };

  const handleUploadRecheck = async (
    recheckMode: 'targeted' | 'full',
    explicitChecks?: CheckType[],
  ) => {
    if (!uploadSessionId) {
      setError('当前复检会话不可用，请重新上传文件发起首轮审查');
      return;
    }
    if (!recheckBidFile) {
      setError('请先选择修改后的新版投标文件');
      return;
    }
    const targetChecks =
      recheckMode === 'full'
        ? []
        : (explicitChecks && explicitChecks.length > 0 ? explicitChecks : recheckSelectedChecks);
    if (recheckMode === 'targeted' && targetChecks.length === 0) {
      setError('请至少勾选 1 项需要定向复检的子项，或直接选择「全量复检」');
      return;
    }

    const runToken = ++pollRunTokenRef.current;
    const reqBid = recheckBidFile;
    const reqTender = recheckTenderFile;
    const recheckTitle =
      recheckMode === 'full'
        ? '修改稿全量复检'
        : `修改稿定向复检（${targetChecks.length} 项）`;

    setLoading(true);
    setError('');
    setNotice('');
    setReportExportMsg(null);
    setTaskProgress(null);
    setExpandedChecks({});
    setFullCheckFilter('all');

    try {
      const res = await uploadRecheckSessionApi(uploadSessionId, reqBid, {
        tenderFile: reqTender,
        checkTypes: targetChecks,
        mode: recheckMode,
        asyncMode: true,
      });
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: 'upload_recheck',
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: null,
          meta: {
            mode: 'upload',
            check_type: recheckMode === 'full' ? 'fullCheck' : 'targeted_recheck',
            label: recheckTitle,
            session_id: uploadSessionId,
            scope: recheckMode === 'full' ? 'full_check' : 'targeted_recheck',
            bid_filename: reqBid.name,
            tender_filename: reqTender?.name || uploadSessionTenderName || null,
          },
        });
        if (pollRunTokenRef.current !== runToken) return;
        await pollCheckTask(dataObj.task_id, 'fullCheck', runToken, '', {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: 'upload_recheck',
          title: recheckTitle,
        });
      } else {
        const roundUpdate = applyUploadRoundResult(dataObj, 'fullCheck', {
          sessionId: uploadSessionId,
          bidFilename: reqBid.name,
          tenderFilename: reqTender?.name || uploadSessionTenderName || null,
        });
        const metaBanner: ReportMetaBanner = {
          typeLabel:
            roundUpdate.nextRound.scope === 'targeted_recheck'
              ? `第 ${roundUpdate.nextRound.roundNo} 轮定向复检（${roundUpdate.nextRound.checkTypes.length} 项）`
              : `第 ${roundUpdate.nextRound.roundNo} 轮全量复检`,
          createdAt: roundUpdate.nextRound.createdAt,
          source: 'live',
        };
        if (pollRunTokenRef.current === runToken) {
          setResultCheckType('fullCheck');
          setResults(dataObj);
          setReportMeta(metaBanner);
        }
        persistSnapshot('check:upload', {
          results: dataObj,
          resultCheckType: 'fullCheck',
          activeCheck: 'fullCheck',
          reportMeta: metaBanner,
          error: null,
          bidFileName: reqBid.name,
          tenderFileName: roundUpdate.resolvedTenderName,
          uploadSessionId: roundUpdate.resolvedSessionId,
          uploadSessionTenderName: roundUpdate.resolvedTenderName,
          uploadHasTender: roundUpdate.hasTender,
          uploadRounds: roundUpdate.nextRounds,
          activeUploadRoundNo: roundUpdate.nextRound.roundNo,
        });
      }
      if (pollRunTokenRef.current === runToken) {
        setRecheckBidFile(null);
        setRecheckTenderFile(null);
        setShowReplaceRecheckTender(false);
        setShowCustomRecheckPicker(false);
        if (recheckBidFileRef.current) recheckBidFileRef.current.value = '';
        if (recheckTenderFileRef.current) recheckTenderFileRef.current.value = '';
      }
    } catch (e: unknown) {
      if (pollRunTokenRef.current === runToken) {
        setError(getApiErrorMessage(e, '修改稿复检失败'));
      }
    } finally {
      if (pollRunTokenRef.current === runToken) {
        setLoading(false);
      }
    }
  };

  const handleSaveSelfcheckManual = async (confirmations: Record<string, boolean>) => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId) return;
    const runToken = pollRunTokenRef.current;
    setSelfcheckBusy(true);
    setError('');
    setNotice('');
    try {
      const manualConfirmedIds = Object.entries(confirmations)
        .filter(([, checked]) => checked)
        .map(([id]) => id);
      const res = await checkApi.selfcheck(reqProjectId, {
        rerun_missing: false,
        manual_confirmed_ids: manualConfirmedIds,
      });
      const metaBanner: ReportMetaBanner = {
        reportId: extractReportId(res.data),
        typeLabel: '废标自查清单',
        createdAt: new Date().toISOString(),
        source: 'live',
      };
      const stale = isProjectContextStale(reqProjectId, runToken);
      persistSnapshot(`check:project:${reqProjectId}`, {
        results: res.data,
        resultCheckType: 'selfcheck',
        reportMeta: metaBanner,
        ...(stale ? { bgCompletedAt: Date.now() } : {}),
      });
      void refreshProjects().catch(() => undefined);
      if (stale) return;
      setResultCheckType('selfcheck');
      setResults(res.data);
      setReportMeta(metaBanner);
      setNotice('人工核销记录已保存到当前项目');
      void loadReports(reqProjectId);
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '保存人工确认状态失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setSelfcheckBusy(false);
      }
    }
  };

  const handleRerunSelfcheckMissing = async () => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId) return;
    const runToken = ++pollRunTokenRef.current;
    setSelfcheckBusy(true);
    setLoading(true);
    setError('');
    setNotice('');
    try {
      const res = await checkApi.selfcheck(reqProjectId, { rerun_missing: true }, { asyncMode: true });
      const dataObj = res.data as Record<string, unknown>;
      if (dataObj && typeof dataObj.task_id === 'string' && dataObj.task_id) {
        useTaskStore.getState().notifyTaskStarted({
          task_id: dataObj.task_id,
          task_type: 'selfcheck_rerun',
          status: (dataObj.status as BackgroundTaskResponse['status']) || 'pending',
          project_id: reqProjectId,
          meta: { mode: 'project', check_type: 'selfcheck', label: '废标自查补跑' },
        });
        if (isProjectContextStale(reqProjectId, runToken)) return;
        await pollCheckTask(dataObj.task_id, 'selfcheck', runToken, reqProjectId, {
          immediateFirstPoll: Boolean(dataObj.already_running),
          taskType: 'selfcheck_rerun',
          title: '废标自查补跑',
        });
      } else {
        const metaBanner: ReportMetaBanner = {
          reportId: extractReportId(dataObj),
          typeLabel: '废标自查清单',
          createdAt: new Date().toISOString(),
          source: 'live',
        };
        const stale = isProjectContextStale(reqProjectId, runToken);
        persistSnapshot(`check:project:${reqProjectId}`, {
          results: dataObj,
          resultCheckType: 'selfcheck',
          reportMeta: metaBanner,
          error: null,
          ...(stale ? { bgCompletedAt: Date.now() } : {}),
        });
        void refreshProjects().catch(() => undefined);
        if (stale) return;
        setResultCheckType('selfcheck');
        setResults(dataObj);
        setReportMeta(metaBanner);
        void loadReports(reqProjectId);
      }
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '补跑缺失自查项失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setSelfcheckBusy(false);
        setLoading(false);
      }
    }
  };

  const loadBidSource = async (targetProjectId: string) => {
    const pid = targetProjectId.trim();
    if (!pid) {
      setBidSourceInfo(null);
      return;
    }
    setBidSourceLoading(true);
    try {
      const res = await fetchProjectBidSource(pid);
      if (selectedProjectIdRef.current !== pid) return;
      setBidSourceInfo(res.data);
    } catch {
      if (selectedProjectIdRef.current !== pid) return;
      setBidSourceInfo(null);
    } finally {
      if (selectedProjectIdRef.current === pid) {
        setBidSourceLoading(false);
      }
    }
  };

  const handleSwitchBidSource = async (
    nextSource: 'upload' | 'chapters',
    documentId?: string | null,
  ) => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || bidSourceSwitching) return;
    const runToken = pollRunTokenRef.current;
    setBidSourceSwitching(true);
    setBidUploadMsg(null);
    setError('');
    try {
      const res = await updateProjectBidSource(reqProjectId, {
        source: nextSource,
        document_id: nextSource === 'upload' ? (documentId ?? null) : null,
      });
      if (isProjectContextStale(reqProjectId, runToken)) return;
      setBidSourceInfo(res.data);
      setResults(null);
      setReportMeta(null);
      void loadReports(reqProjectId);
      void loadProjectComparison(reqProjectId);
      const eff = res.data.effective || res.data.bid_source;
      const hashShort = eff?.content_sha256 ? eff.content_sha256.slice(0, 10) : '';
      setBidUploadMsg({
        type: 'success',
        text:
          nextSource === 'chapters'
            ? `已显式切换审查来源为「站内生成章节」${hashShort ? `（摘要 ${hashShort}）` : ''}`
            : `已显式切换审查来源为「外部定稿：${eff?.filename || '已选定稿'}」${hashShort ? `（摘要 ${hashShort}）` : ''}`,
      });
    } catch (e) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '切换审查定稿来源失败') });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidSourceSwitching(false);
      }
    }
  };

  const handleUploadBid = async () => {
    const reqProjectId = selectedProjectId;
    const fileToUpload = projectBidFile;
    if (!reqProjectId || !fileToUpload) return;
    const runToken = pollRunTokenRef.current;
    setBidUploading(true);
    setBidUploadMsg(null);
    try {
      const res = await checkApi.uploadBid(reqProjectId, fileToUpload);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const textLength = (res.data as { text_length?: number })?.text_length ?? 0;
      setBidUploadMsg({ type: 'success', text: `定稿已上传（解析 ${textLength} 字），项目审查来源已固定为该外部定稿` });
      setProjectBidFile(null);
      if (projectBidFileRef.current) {
        projectBidFileRef.current.value = '';
      }
      void loadBidSource(reqProjectId);
    } catch (e) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '上传失败') });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploading(false);
      }
    }
  };

  const handleClearBidDocuments = async () => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || bidClearing) return;
    const runToken = pollRunTokenRef.current;
    setBidClearing(true);
    setBidUploadMsg(null);
    try {
      const res = await checkApi.clearBidDocuments(reqProjectId);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const deleted = res.data?.deleted ?? 0;
      const serverMsg = (res.data as { message?: string })?.message;
      setProjectBidFile(null);
      if (projectBidFileRef.current) {
        projectBidFileRef.current.value = '';
      }
      setConfirmClearBid(false);
      setBidUploadMsg({
        type: 'success',
        text:
          serverMsg ||
          (deleted > 0
            ? `已删除 ${deleted} 份外部定稿；请显式重新选择审查定稿来源（系统不会静默回退至站内章节）`
            : '项目中没有已上传的外部定稿'),
      });
      void loadBidSource(reqProjectId);
    } catch (e) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidUploadMsg({ type: 'error', text: getApiErrorMessage(e, '删除定稿失败') });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setBidClearing(false);
      }
    }
  };

  const handleCheck = () => {
    if (checkMode === 'upload') {
      handleUploadCheck();
    } else {
      handleProjectCheck();
    }
  };

  const getRiskBadgeTone = (level: string): Tone => {
    switch (String(level || '').toLowerCase()) {
      case 'high':
      case 'critical': return 'danger';
      case 'medium':
      case 'unrated':
      case 'unknown': return 'warning';
      case 'low': return 'success';
      case 'not_applicable': return 'neutral';
      default: return 'neutral';
    }
  };

  const loadReports = async (targetProjectId: string) => {
    const pid = targetProjectId.trim();
    if (!pid) return;
    const seq = ++reportsSeqRef.current;
    setReportsLoadError('');
    try {
      const res = await checkApi.listReports(pid);
      if (reportsSeqRef.current !== seq || selectedProjectIdRef.current !== pid) return;
      setReports(res.data.reports || []);
      setReportsLoadError('');
    } catch (e) {
      if (reportsSeqRef.current !== seq || selectedProjectIdRef.current !== pid) return;
      setReportsLoadError(getApiErrorMessage(e, '历史检查报告列表加载失败，请稍后重试'));
    }
  };

  const handleViewReportDetail = async (reportId: string) => {
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || !reportId) return;
    const runToken = pollRunTokenRef.current;
    setLoadingReportId(reportId);
    setError('');
    setNotice('');
    setReportExportMsg(null);
    try {
      const res = await checkApi.getReportDetail(reqProjectId, reportId);
      if (isProjectContextStale(reqProjectId, runToken)) return;
      const detail = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;
      const rawType = String(detail.route_key || detail.type || '');
      const mappedType = mapBackendReportTypeToCheckType(rawType);
      const normalizedResults = normalizeReportDetailToResults(detail, mappedType);
      const metaBanner: ReportMetaBanner = {
        reportId: String(detail.id || reportId),
        typeLabel: getReportTypeLabel(String(detail.type || rawType)),
        createdAt: typeof detail.created_at === 'string' ? detail.created_at : null,
        source: 'history_click',
      };
      setResultCheckType(mappedType);
      setResults(normalizedResults);
      setReportMeta(metaBanner);
      setFullCheckFilter('all');
      setExpandedChecks({});
      persistSnapshot(`check:project:${reqProjectId}`, {
        results: normalizedResults,
        resultCheckType: mappedType,
        reportMeta: metaBanner,
      });
      requestAnimationFrame(() => {
        resultsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    } catch (e: unknown) {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setError(getApiErrorMessage(e, '加载历史报告详情失败'));
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setLoadingReportId(null);
      }
    }
  };

  const handleExportReport = async (
    reportId: string,
    format: 'markdown' | 'html' | 'pdf' = 'markdown',
  ) => {
    setOpenExportMenu(null);
    const reqProjectId = selectedProjectId;
    if (!reqProjectId || exportingKey) return;
    const runToken = pollRunTokenRef.current;
    const currentKey = `${reportId}:${format}`;
    setExportingKey(currentKey);
    setReportExportMsg(null);
    try {
      const res = await checkApi.exportReport(reqProjectId, reportId, format);
      const mimeMap: Record<string, string> = {
        markdown: 'text/markdown;charset=utf-8',
        html: 'text/html;charset=utf-8',
        pdf: 'application/pdf',
      };
      const extMap: Record<string, string> = {
        markdown: 'md',
        html: 'html',
        pdf: 'pdf',
      };
      const blob = new Blob([res.data as unknown as BlobPart], { type: mimeMap[format] || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const proj = projects.find((p) => p.id === reqProjectId);
      const safeName = (proj?.name || '投标项目').replace(/[\\/:*?"<>|\s]+/g, '_');
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}_合规审查报告.${extMap[format] || format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setReportExportMsg({ type: 'success', text: `审查报告（${format === 'markdown' ? 'Markdown' : format.toUpperCase()}）已开始下载` });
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
            msg = text.slice(0, 200) || `导出失败（HTTP ${err.response?.status ?? '未知'}）`;
          }
        } catch {
          msg = `导出失败（HTTP ${err.response?.status ?? '未知'}）`;
        }
      } else {
        msg = getApiErrorMessage(e, `导出 ${format.toUpperCase()} 报告失败`);
      }
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setReportExportMsg({ type: 'error', text: msg });
      }
    } finally {
      if (!isProjectContextStale(reqProjectId, runToken)) {
        setExportingKey(null);
      }
    }
  };

  useEffect(() => {
    const runToken = ++pollRunTokenRef.current;
    const reportsSeq = ++reportsSeqRef.current;
    setLoading(false);
    setTaskProgress(null);
    setError('');
    setNotice('');
    setReportsLoadError('');
    setSelfcheckBusy(false);
    setBidUploading(false);
    setBidClearing(false);
    setLoadingReportId(null);
    setReportExportMsg(null);
    setExportingKey(null);
    setBidUploadMsg(null);
    setConfirmClearBid(false);
    setOpenExportMenu(null);
    setProjectBidFile(null);
    setFullCheckFilter('all');
    setExpandedChecks({});

    if (checkMode === 'project') {
      if (!selectedProjectId) {
        setReports([]);
        setResults(null);
        setReportMeta(null);
        setBidSourceInfo(null);
        setProjectComparison(null);
        setActiveCheck('fullCheck');
        return;
      }

      void loadBidSource(selectedProjectId);
      void loadProjectComparison(selectedProjectId);

      const targetProjectId = selectedProjectId;
      const snapKey = `check:project:${targetProjectId}`;
      const snap = useTaskStore.getState().getPageSnapshot<CheckPageSnapshot>(snapKey);
      lastSyncedBgCompletedRef.current = snap?.bgCompletedAt || 0;
      const hasCachedResults = Boolean(snap?.results);
      const isSingleCheckInFlight = Boolean(
        snap?.singleCheckLoading && Date.now() - (snap.singleCheckStartedAt || 0) < 310_000,
      );
      const hadSnapshotError = Boolean(snap?.error);

      setActiveCheck(snap?.activeCheck || 'fullCheck');
      if (snap?.results) {
        setResultCheckType(snap.resultCheckType || 'fullCheck');
        setResults(snap.results);
        setReportMeta(snap.reportMeta || null);
      } else {
        setResults(null);
        setReportMeta(null);
      }
      if (snap?.error) {
        setError(snap.error);
        persistSnapshot(snapKey, { error: null });
      }

      const recoverProject = async () => {
        const [tasksOutcome, reportsOutcome] = await Promise.allSettled([
          tasksApi.list({
            project_id: targetProjectId,
            task_types: ['full_check', 'single_check', 'selfcheck_rerun'],
          }),
          checkApi.listReports(targetProjectId, true),
        ]);
        if (isProjectContextStale(targetProjectId, runToken)) return;

        let latestDetail: Record<string, unknown> | null = null;
        if (reportsOutcome.status === 'fulfilled') {
          const repData = reportsOutcome.value.data as {
            reports?: Array<{ id: string; type: string; risk_level: string; created_at: string }>;
            latest_report_detail?: Record<string, unknown> | null;
            latest_detail?: Record<string, unknown> | null;
          };
          if (reportsSeqRef.current === reportsSeq && selectedProjectIdRef.current === targetProjectId) {
            setReports(repData.reports || []);
            setReportsLoadError('');
          }
          latestDetail = repData.latest_report_detail ?? repData.latest_detail ?? null;
        } else if (reportsSeqRef.current === reportsSeq && selectedProjectIdRef.current === targetProjectId) {
          setReportsLoadError(getApiErrorMessage(reportsOutcome.reason, '历史检查报告列表加载失败，请稍后重试'));
        }

        const taskData = tasksOutcome.status === 'fulfilled' ? tasksOutcome.value.data : null;
        const activeTask = taskData?.active_task ?? null;
        const latestTask = taskData?.latest_task ?? null;

        if (activeTask && activeTask.task_id) {
          const recoveredType = resolveCheckTypeFromTask(activeTask);
          const recoveredTitle = resolveTaskTitle(activeTask, recoveredType);
          setActiveCheck(recoveredType);
          setLoading(true);
          if (activeTask.task_type === 'selfcheck_rerun') {
            setSelfcheckBusy(true);
          }
          setError('');
          setTaskProgress({
            taskId: activeTask.task_id,
            taskType: activeTask.task_type,
            checkType: recoveredType,
            title: recoveredTitle,
            progress: toProgressPct(activeTask.progress),
            message: String(activeTask.progress_message || `正在执行${recoveredTitle}...`),
            elapsed: Math.round(Number(activeTask.elapsed_seconds ?? 0)),
          });
          try {
            await pollCheckTask(activeTask.task_id, recoveredType, runToken, targetProjectId, {
              initialTask: activeTask,
              taskType: activeTask.task_type,
              title: recoveredTitle,
            });
          } finally {
            if (!isProjectContextStale(targetProjectId, runToken)) {
              setLoading(false);
              setSelfcheckBusy(false);
            }
          }
          return;
        }

        let restoredFromTask = false;
        let hadTaskError = false;
        if (latestTask && !useTaskStore.getState().isTaskConsumed(latestTask.task_id)) {
          const recoveredType = resolveCheckTypeFromTask(latestTask);
          const recoveredTitle = resolveTaskTitle(latestTask, recoveredType);
          if (latestTask.status === 'cancelled') {
            useTaskStore.getState().markTaskConsumed(latestTask.task_id);
            hadTaskError = true;
            setError('');
            setNotice(latestTask.error || `${recoveredTitle}已取消，如需审查可随时重新发起。`);
          } else if (
            latestTask.status === 'failed' ||
            (latestTask.status === 'completed' && latestTask.success === false)
          ) {
            useTaskStore.getState().markTaskConsumed(latestTask.task_id);
            hadTaskError = true;
            setError(latestTask.error || `后台${recoveredTitle}执行失败`);
          } else if (latestTask.status === 'completed') {
            try {
              const fullRes = await tasksApi.get(latestTask.task_id);
              if (isProjectContextStale(targetProjectId, runToken)) return;
              useTaskStore.getState().markTaskConsumed(latestTask.task_id);
              const fullTask = fullRes.data;
              if (fullTask?.result && typeof fullTask.result === 'object') {
                const resultObj = fullTask.result as Record<string, unknown>;
                const metaBanner: ReportMetaBanner = {
                  reportId: extractReportId(resultObj, latestTask.report_id),
                  typeLabel: recoveredTitle,
                  createdAt: fullTask.created_at
                    ? new Date(fullTask.created_at * 1000).toISOString()
                    : new Date().toISOString(),
                  source: 'task_recovery',
                };
                setResultCheckType(recoveredType);
                setResults(resultObj);
                setReportMeta(metaBanner);
                persistSnapshot(snapKey, {
                  results: resultObj,
                  resultCheckType: recoveredType,
                  activeCheck: recoveredType,
                  reportMeta: metaBanner,
                  error: null,
                });
                void refreshProjects().catch(() => undefined);
                restoredFromTask = true;
              }
            } catch {
              // 若任务详情已过期，降级回显最新持久化报告
            }
          }
        }

        if (
          !restoredFromTask &&
          !hadTaskError &&
          !hasCachedResults &&
          !isSingleCheckInFlight &&
          !hadSnapshotError &&
          latestDetail &&
          typeof latestDetail === 'object'
        ) {
          const rawType = String(latestDetail.route_key || latestDetail.type || '');
          const mappedType = mapBackendReportTypeToCheckType(rawType);
          const normalizedResults = normalizeReportDetailToResults(latestDetail, mappedType);
          const metaBanner: ReportMetaBanner = {
            reportId: typeof latestDetail.id === 'string' ? latestDetail.id : undefined,
            typeLabel: getReportTypeLabel(String(latestDetail.type || rawType)),
            createdAt: typeof latestDetail.created_at === 'string' ? latestDetail.created_at : null,
            source: 'latest_report',
          };
          setResultCheckType(mappedType);
          setResults(normalizedResults);
          setReportMeta(metaBanner);
          persistSnapshot(snapKey, {
            results: normalizedResults,
            resultCheckType: mappedType,
            reportMeta: metaBanner,
          });
        }
      };

      void recoverProject();
      return;
    }

    // 外部上传模式（checkMode === 'upload'）：恢复快照并检测后台上传任务 / 项目活跃任务
    setProjectComparison(null);
    const uploadSnap = useTaskStore.getState().getPageSnapshot<CheckPageSnapshot>('check:upload');
    lastSyncedBgCompletedRef.current = uploadSnap?.bgCompletedAt || 0;
    setActiveCheck(uploadSnap?.activeCheck || 'fullCheck');
    const restoredRounds = Array.isArray(uploadSnap?.uploadRounds) ? uploadSnap.uploadRounds : [];
    uploadRoundsRef.current = restoredRounds;
    setUploadRounds(restoredRounds);
    setUploadSessionId(uploadSnap?.uploadSessionId ?? null);
    setUploadSessionTenderName(uploadSnap?.uploadSessionTenderName ?? uploadSnap?.tenderFileName ?? null);
    setUploadHasTender(Boolean(uploadSnap?.uploadHasTender ?? uploadSnap?.tenderFileName));
    setActiveUploadRoundNo(
      uploadSnap?.activeUploadRoundNo ??
      (restoredRounds.length > 0 ? restoredRounds[restoredRounds.length - 1].roundNo : null),
    );
    if (restoredRounds.length > 0) {
      setRecheckSelectedChecks(resolveDefaultRecheckSelection(restoredRounds[restoredRounds.length - 1]));
    }
    if (uploadSnap?.results) {
      setResultCheckType(uploadSnap.resultCheckType || 'fullCheck');
      setResults(uploadSnap.results);
      setReportMeta(uploadSnap.reportMeta || null);
    } else {
      setResults(null);
      setReportMeta(null);
    }
    if (uploadSnap?.error) {
      setError(uploadSnap.error);
      persistSnapshot('check:upload', { error: null });
    }
    if (uploadSnap?.bidFileName || uploadSnap?.tenderFileName) {
      setUploadFileHints((prev) => ({
        bidFileName: prev.bidFileName ?? uploadSnap.bidFileName ?? null,
        tenderFileName: prev.tenderFileName ?? uploadSnap.tenderFileName ?? null,
      }));
    }

    const recoverUpload = async () => {
      const shouldProbeProjectActive =
        !userPickedUploadRef.current &&
        searchParams.get('mode') !== 'upload' &&
        Boolean(selectedProjectId);

      const [uploadTasksOutcome, projectTasksOutcome] = await Promise.allSettled([
        tasksApi.list({
          task_types: ['upload_full_check', 'upload_single_check', 'upload_recheck', 'full_check'],
          projectless_only: true,
        }),
        shouldProbeProjectActive
          ? tasksApi.list({
              project_id: selectedProjectId,
              task_types: ['full_check', 'single_check', 'selfcheck_rerun'],
            })
          : Promise.resolve(null),
      ]);
      if (pollRunTokenRef.current !== runToken) return;

      const uploadData = uploadTasksOutcome.status === 'fulfilled' ? uploadTasksOutcome.value.data : null;
      const uploadActive = uploadData?.active_task ?? null;
      const uploadLatest = uploadData?.latest_task ?? null;

      if (
        !uploadActive &&
        shouldProbeProjectActive &&
        projectTasksOutcome.status === 'fulfilled' &&
        projectTasksOutcome.value?.data?.active_task
      ) {
        writeStoredCheckMode('project');
        setCheckMode('project');
        return;
      }

      if (uploadActive && uploadActive.task_id) {
        const recoveredType = resolveCheckTypeFromTask(uploadActive);
        const recoveredTitle = resolveTaskTitle(uploadActive, recoveredType);
        const metaBid = typeof uploadActive.meta?.bid_filename === 'string' ? uploadActive.meta.bid_filename : null;
        const metaTender =
          typeof uploadActive.meta?.tender_filename === 'string' ? uploadActive.meta.tender_filename : null;
        const metaSessionId =
          typeof uploadActive.meta?.session_id === 'string' ? uploadActive.meta.session_id : null;
        if (metaSessionId) {
          setUploadSessionId(metaSessionId);
        }
        if (metaBid || metaTender) {
          setUploadFileHints((prev) => ({
            bidFileName: metaBid ?? prev.bidFileName,
            tenderFileName: metaTender ?? prev.tenderFileName,
          }));
          persistSnapshot('check:upload', {
            bidFileName: metaBid ?? uploadSnap?.bidFileName ?? null,
            tenderFileName: metaTender ?? uploadSnap?.tenderFileName ?? null,
            ...(metaSessionId ? { uploadSessionId: metaSessionId } : {}),
          });
        }
        setActiveCheck(recoveredType);
        setLoading(true);
        setError('');
        setTaskProgress({
          taskId: uploadActive.task_id,
          taskType: uploadActive.task_type,
          checkType: recoveredType,
          title: recoveredTitle,
          progress: toProgressPct(uploadActive.progress),
          message: String(uploadActive.progress_message || `正在执行${recoveredTitle}...`),
          elapsed: Math.round(Number(uploadActive.elapsed_seconds ?? 0)),
        });
        try {
          await pollCheckTask(uploadActive.task_id, recoveredType, runToken, '', {
            initialTask: uploadActive,
            taskType: uploadActive.task_type,
            title: recoveredTitle,
          });
        } finally {
          if (pollRunTokenRef.current === runToken) {
            setLoading(false);
          }
        }
        return;
      }

      if (uploadLatest && !useTaskStore.getState().isTaskConsumed(uploadLatest.task_id)) {
        const recoveredType = resolveCheckTypeFromTask(uploadLatest);
        const recoveredTitle = resolveTaskTitle(uploadLatest, recoveredType);
        if (uploadLatest.status === 'cancelled') {
          useTaskStore.getState().markTaskConsumed(uploadLatest.task_id);
          setError('');
          setNotice(uploadLatest.error || `外部标书${recoveredTitle}已取消，如需审查可随时重新发起。`);
        } else if (
          uploadLatest.status === 'failed' ||
          (uploadLatest.status === 'completed' && uploadLatest.success === false)
        ) {
          useTaskStore.getState().markTaskConsumed(uploadLatest.task_id);
          setError(uploadLatest.error || `外部标书${recoveredTitle}失败`);
        } else if (uploadLatest.status === 'completed') {
          try {
            const fullRes = await tasksApi.get(uploadLatest.task_id);
            if (pollRunTokenRef.current !== runToken) return;
            useTaskStore.getState().markTaskConsumed(uploadLatest.task_id);
            const fullTask = fullRes.data;
            if (fullTask?.result && typeof fullTask.result === 'object') {
              const resultObj = fullTask.result as Record<string, unknown>;
              const metaBid =
                typeof resultObj.bid_filename === 'string'
                  ? resultObj.bid_filename
                  : typeof fullTask.meta?.bid_filename === 'string'
                    ? fullTask.meta.bid_filename
                    : null;
              const metaTender =
                typeof resultObj.tender_filename === 'string'
                  ? resultObj.tender_filename
                  : typeof fullTask.meta?.tender_filename === 'string'
                    ? fullTask.meta.tender_filename
                    : null;
              const metaSessionId =
                typeof resultObj.session_id === 'string'
                  ? resultObj.session_id
                  : typeof fullTask.meta?.session_id === 'string'
                    ? fullTask.meta.session_id
                    : null;
              const effectiveViewType: CheckType =
                resultObj.scope === 'targeted_recheck' || resultObj.scope === 'full_check'
                  ? 'fullCheck'
                  : recoveredType;
              const roundUpdate = applyUploadRoundResult(resultObj, effectiveViewType, {
                sessionId: metaSessionId,
                bidFilename: metaBid,
                tenderFilename: metaTender,
              });
              const metaBanner: ReportMetaBanner = {
                typeLabel: recoveredTitle,
                createdAt: fullTask.created_at
                  ? new Date(fullTask.created_at * 1000).toISOString()
                  : new Date().toISOString(),
                source: 'task_recovery',
              };
              setResultCheckType(effectiveViewType);
              setResults(resultObj);
              setReportMeta(metaBanner);
              if (metaBid || metaTender) {
                setUploadFileHints((prev) => ({
                  bidFileName: metaBid ?? prev.bidFileName,
                  tenderFileName: metaTender ?? prev.tenderFileName,
                }));
              }
              persistSnapshot('check:upload', {
                results: resultObj,
                resultCheckType: effectiveViewType,
                activeCheck: effectiveViewType,
                reportMeta: metaBanner,
                error: null,
                uploadSessionId: roundUpdate.resolvedSessionId,
                uploadSessionTenderName: roundUpdate.resolvedTenderName,
                uploadHasTender: roundUpdate.hasTender,
                uploadRounds: roundUpdate.nextRounds,
                activeUploadRoundNo: roundUpdate.nextRound.roundNo,
                ...(metaBid ? { bidFileName: metaBid } : {}),
                ...(metaTender ? { tenderFileName: metaTender } : {}),
              });
            }
          } catch {
            // 忽略已过期任务
          }
        }
      }
    };

    void recoverUpload();
  }, [selectedProjectId, checkMode]);

  const checkGroups: Array<{ key: string; title: string; subtitle: string; keys: CheckType[] }> = [
    {
      key: 'core',
      title: '核心合规与招投标对照',
      subtitle: '硬性响应、废标红线与评分覆盖',
      keys: ['fullCheck', 'compliance', 'disqualification', 'mandatoryReq', 'crossCheck', 'fitScore'],
    },
    {
      key: 'qualification',
      title: '资质、商务与程序合规',
      subtitle: '证书有效期、保证金、签章与电子标规范',
      keys: ['qualification', 'deposit', 'signature', 'validity', 'sampleReport', 'jointBid', 'ebidSubmit'],
    },
    {
      key: 'quality',
      title: '报价与内容质量风控',
      subtitle: '报价逻辑、跨章一致性、查重与文本质检',
      keys: ['pricing', 'pricingLogic', 'consistency', 'duplicate', 'docIntegrity', 'aiTextCheck', 'selfcheck', 'riskScore'],
    },
  ];

  // 严格对齐后端 services/routers/check.py 单投标书白名单：
  // 仅 consistency / duplicate / aiTextCheck 支持免招标文件，聚合项（fullCheck / selfcheck / riskScore）自动降级为标书自检子集，其余 15 项均强制需招标文件
  const BID_ONLY_SINGLE_CHECKS = new Set<CheckType>(['consistency', 'duplicate', 'aiTextCheck']);
  const BID_ONLY_AGGREGATE_CHECKS = new Set<CheckType>(['fullCheck', 'selfcheck', 'riskScore']);
  const needsTenderCheck = (key: CheckType): boolean =>
    !BID_ONLY_SINGLE_CHECKS.has(key) && !BID_ONLY_AGGREGATE_CHECKS.has(key);

  const ALLOWED_UPLOAD_EXTS = ['.docx', '.doc', '.wps', '.pdf', '.txt', '.md'];

  const renderUploadZone = (
    zoneKey: 'bid' | 'tender',
    label: string,
    file: File | null,
    setFileFn: (f: File | null) => void,
    ref: React.RefObject<HTMLInputElement | null>,
    accept: string,
    required: boolean,
  ) => {
    const isDragging = dragOverZone === zoneKey;
    return (
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <label className="block text-sm font-medium text-body mb-0">
            {label} {required && <span className="text-destructive">*</span>}
          </label>
          {file && (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (ref.current) ref.current.value = '';
                setFileFn(null);
              }}
              className="h-6 px-1.5 py-0 text-destructive hover:not-disabled:text-destructive"
            >
              移除文件
            </Button>
          )}
        </div>
        <div
          className={cn(
            'cursor-pointer rounded-lg px-4 py-5 text-center transition-all',
            isDragging
              ? 'border-[1.5px] border-dashed border-primary bg-primary-soft'
              : file
                ? 'border-[1.5px] border-success-border bg-success-soft/50'
                : 'border-[1.5px] border-dashed border-input bg-muted/50',
          )}
          role="button"
          tabIndex={0}
          aria-label={file ? `替换${label}：${file.name}` : `上传${label}`}
          onClick={() => ref.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              ref.current?.click();
            }
          }}
          onDragEnter={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (dragOverZone !== zoneKey) setDragOverZone(zoneKey);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (dragOverZone !== zoneKey) setDragOverZone(zoneKey);
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragOverZone((prev) => (prev === zoneKey ? null : prev));
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setDragOverZone(null);
            const dropped = e.dataTransfer?.files?.[0];
            if (!dropped) return;
            const lower = dropped.name.toLowerCase();
            if (!ALLOWED_UPLOAD_EXTS.some((ext) => lower.endsWith(ext))) {
              setError(`不支持的文件格式：${dropped.name}（仅支持 .docx / .doc / .wps / .pdf / .txt / .md）`);
              return;
            }
            setError('');
            if (ref.current) ref.current.value = '';
            setFileFn(dropped);
          }}
        >
          <Upload
            className={cn(
              'mx-auto mt-0 mb-2 size-6',
              isDragging ? 'text-primary' : file ? 'text-success' : 'text-muted-foreground/70',
            )}
          />
          <div className="text-sm font-medium break-all text-foreground">
            {isDragging ? '松开鼠标即可上传文件' : file ? file.name : '点击或拖拽文件到此处上传'}
          </div>
          <div className={cn('mt-1 text-xs', file ? 'text-success-strong' : 'text-muted-foreground')}>
            {file ? `${(file.size / 1024).toFixed(1)} KB · 点击或拖拽可替换` : '支持 .docx .doc .wps .pdf .txt .md 格式'}
          </div>
        </div>
        <input
          className="hidden"
          ref={ref}
          type="file"
          accept={accept}
          onChange={(e) => {
            const picked = e.target.files?.[0] || null;
            if (picked) {
              setError('');
              setFileFn(picked);
            }
            e.target.value = '';
          }}
        />
      </div>
    );
  };

  const renderFullCheckSummary = (data: Record<string, unknown>, fullRaw: Record<string, unknown>) => {
    const checks = Object.entries(data);
    let passCount = 0;
    let mediumCount = 0;
    let failCount = 0;
    let skippedCount = 0;
    let errorCount = 0;
    let unevaluatedCount = 0;
    let notApplicableCount = 0;

    const checkItems = checks.map(([key, val]) => {
      const rawEntry = (val && typeof val === 'object' && !Array.isArray(val))
        ? (val as Record<string, unknown>)
        : { success: false, error: '返回格式异常' };
      const d = (rawEntry.data && typeof rawEntry.data === 'object' && !Array.isArray(rawEntry.data))
        ? (rawEntry.data as Record<string, unknown>)
        : {};
      const isSkippedNoTender = isSkippedMissingTenderEntry(rawEntry);
      const success = !isSkippedNoTender && rawEntry.success !== false;
      const errText = typeof rawEntry.error === 'string' ? rawEntry.error : '';

      const normalized = normalizeCompareRows(d, key);
      let rowFailCnt = 0;
      let rowPartialCnt = 0;
      let rowTotalCnt = 0;
      if (normalized.mode === 'compare') {
        rowTotalCnt = normalized.rows.length;
        rowFailCnt = normalized.rows.filter((r) => r.bucket === 'fail').length;
        rowPartialCnt = normalized.rows.filter((r) => r.bucket === 'partial').length;
      } else if (normalized.mode === 'consistency') {
        rowTotalCnt = normalized.consistencyRows.length;
        rowFailCnt = normalized.consistencyRows.filter((c) => strVal(c, 'status').toLowerCase() === 'inconsistent').length;
        rowPartialCnt = normalized.consistencyRows.filter((c) => strVal(c, 'status').toLowerCase() === 'warning').length;
      }

      const evalStatus = (
        strVal(rawEntry, 'evaluation_status') ||
        strVal(d, 'evaluation_status')
      ).toLowerCase();
      const riskLevel = (
        strVal(rawEntry, 'risk_level') ||
        strVal(d, 'risk_level', 'overall_risk')
      ).toLowerCase();
      const isNotApplicable = success && (evalStatus === 'not_applicable' || riskLevel === 'not_applicable');
      const isUnevaluated =
        success &&
        !isNotApplicable &&
        (evalStatus === 'unevaluated' || riskLevel === 'unrated' || riskLevel === 'unknown');
      const hasCritical = Boolean(d.has_critical_issues || d.disqualification_risk);
      const isHigh = success && !isUnevaluated && !isNotApplicable && (riskLevel === 'high' || riskLevel === 'critical' || hasCritical || rowFailCnt > 0);
      const isMedium = success && !isUnevaluated && !isNotApplicable && !isHigh && (riskLevel === 'medium' || rowPartialCnt > 0);

      if (isSkippedNoTender) skippedCount++;
      else if (!success) errorCount++;
      else if (isUnevaluated) unevaluatedCount++;
      else if (isNotApplicable) notApplicableCount++;
      else if (isHigh) failCount++;
      else if (isMedium) mediumCount++;
      else passCount++;

      // 生成每行一行式摘要，方便用户不展开也能掌握关键信息；跳过项不写摘要，状态由右侧「未对比」徽标表达
      let brief = '';
      if (isSkippedNoTender) {
        brief = '';
      } else if (!success) {
        brief = errText ? `异常：${errText}` : '检查执行异常';
      } else if (isUnevaluated) {
        brief = strVal(d, 'unevaluated_reason') || '未产出有效核查证据，未完成评估';
      } else if (isNotApplicable) {
        brief = strVal(d, 'not_applicable_reason') || '本项目不适用';
      } else if (rowTotalCnt > 0) {
        const parts = [`共 ${rowTotalCnt} 项`];
        if (rowFailCnt > 0) parts.push(`${rowFailCnt} 项不满足`);
        if (rowPartialCnt > 0) parts.push(`${rowPartialCnt} 项待核实`);
        if (rowFailCnt === 0 && rowPartialCnt === 0) parts.push('全部通过');
        brief = parts.join(' · ');
      } else if (d.fit_score !== undefined && d.fit_score !== null) {
        brief = `贴合度得分：${String(d.fit_score)} 分`;
      } else if (d.duplicate_score !== undefined && d.duplicate_score !== null) {
        brief = `重复度：${String(d.duplicate_score)}%`;
      } else if (d.composite_score !== undefined && d.composite_score !== null) {
        brief = `综合风险分：${String(d.composite_score)} 分`;
      }

      const label = checkOptions.find((o) => o.key === key)?.label || getReportTypeLabel(key);
      const isAbnormal = !isSkippedNoTender && (!success || isUnevaluated || isHigh || isMedium);

      return {
        key,
        label,
        success,
        isSkippedNoTender,
        isUnevaluated,
        isNotApplicable,
        riskLevel,
        isHigh,
        isMedium,
        isAbnormal,
        brief,
        rawEntry,
      };
    });

    const abnormalItems = checkItems.filter((item) => item.isAbnormal);
    const skippedItems = checkItems.filter((item) => item.isSkippedNoTender);
    const visibleItems =
      fullCheckFilter === 'risk'
        ? abnormalItems
        : fullCheckFilter === 'skipped'
          ? skippedItems
          : checkItems;

    const toggleExpand = (key: string) => {
      setExpandedChecks((prev) => ({ ...prev, [key]: !prev[key] }));
    };

    const expandAllAbnormal = () => {
      const next: Record<string, boolean> = {};
      for (const item of abnormalItems) {
        next[item.key] = true;
      }
      setExpandedChecks(next);
    };

    const collapseAll = () => setExpandedChecks({});

    const attachedRisk = (fullRaw.risk_score && typeof fullRaw.risk_score === 'object' && Object.keys(fullRaw.risk_score as object).length > 0)
      ? (fullRaw.risk_score as Record<string, unknown>)
      : null;
    const attachedSelfcheck = (fullRaw.selfcheck && typeof fullRaw.selfcheck === 'object' && Object.keys(fullRaw.selfcheck as object).length > 0)
      ? (fullRaw.selfcheck as Record<string, unknown>)
      : null;
    const isTargetedRecheck = fullRaw.scope === 'targeted_recheck';
    const targetedSummaryObj =
      fullRaw.targeted_summary && typeof fullRaw.targeted_summary === 'object' && !Array.isArray(fullRaw.targeted_summary)
        ? (fullRaw.targeted_summary as Record<string, unknown>)
        : null;
    const allTargetedPassed = isTargetedRecheck && targetedSummaryObj?.all_targeted_passed === true;
    const gateCanRelease = !isTargetedRecheck && fullRaw.can_release === true && fullRaw.coverage_complete !== false;
    const gateBlocked =
      isTargetedRecheck ||
      fullRaw.can_release === false ||
      fullRaw.gate_passed === false ||
      fullRaw.coverage_complete === false ||
      errorCount > 0 ||
      unevaluatedCount > 0;
    const gateConclusion = typeof fullRaw.conclusion === 'string' ? fullRaw.conclusion : '';
    const missingMandatory = Array.isArray(fullRaw.missing_mandatory_checks)
      ? fullRaw.missing_mandatory_checks.map((x) => getReportTypeLabel(String(x))).filter(Boolean)
      : [];
    const failedChecksList = Array.isArray(fullRaw.failed_checks)
      ? fullRaw.failed_checks.map((x) => getReportTypeLabel(String(x))).filter(Boolean)
      : [];
    const viewKeyPrefix = `${checkMode === 'project' ? (selectedProjectId || 'no-project') : 'upload'}-${reportMeta?.reportId || reportMeta?.createdAt || 'live'}`;
    const isRiskExpanded = Boolean(expandedChecks.__attached_risk);
    const isSelfcheckExpanded = Boolean(expandedChecks.__attached_selfcheck);

    return (
      <div className="min-w-0 max-w-full">
        {/* 顶层覆盖度与放行门禁结论条（A2：定向复检或任意必检项未评估/失败严禁展示全量放行） */}
        {(gateConclusion || gateBlocked || gateCanRelease) && (
          <Alert
            variant={
              failCount > 0 || fullRaw.has_critical === true
                ? 'danger'
                : isTargetedRecheck
                  ? (allTargetedPassed ? 'info' : 'warning')
                  : gateBlocked
                    ? 'warning'
                    : 'success'
            }
            layout="stacked"
            className="mb-3.5 gap-1.5"
          >
            <AlertHeader>
              <AlertTitle className="flex-wrap gap-2 font-bold">
                {gateCanRelease && !gateBlocked ? <CheckCircle2 className="size-4" /> : isTargetedRecheck && allTargetedPassed ? <Info className="size-4" /> : <AlertTriangle className="size-4" />}
                <span>
                  {isTargetedRecheck
                    ? `定向复检已完成（仅复核勾选的 ${checkItems.length} 项；未覆盖其余必检项，不构成全量放行结论）`
                    : gateCanRelease && !gateBlocked
                      ? '本轮全面体检门禁通过：全部必检项已完成评估'
                      : '本轮全面体检未通过放行门禁（禁止评定低风险或直接放行）'}
                </span>
                {isTargetedRecheck && (
                  <Badge variant="primary">定向复检</Badge>
                )}
                {typeof fullRaw.risk_level === 'string' && fullRaw.risk_level && (
                  <Badge variant={getRiskBadgeTone(fullRaw.risk_level)}>
                    {ENUM_ZH_LABELS[fullRaw.risk_level.toLowerCase()] || fullRaw.risk_level}
                  </Badge>
                )}
              </AlertTitle>
            </AlertHeader>
            {gateConclusion && (
              <div className="text-xs leading-normal">{humanizeCheckText(gateConclusion)}</div>
            )}
            {(missingMandatory.length > 0 || failedChecksList.length > 0) && (
              <div className="text-xs leading-normal">
                {failedChecksList.length > 0 && (
                  <span className="mr-3">失败/超时项：{failedChecksList.join('、')}</span>
                )}
                {missingMandatory.length > 0 && (
                  <span>
                    {isTargetedRecheck ? '本轮未复核必检项：' : '未完成评估必检项：'}
                    {missingMandatory.join('、')}
                  </span>
                )}
              </div>
            )}
          </Alert>
        )}

        {/* 未传招标文件时的说明条（跳过项数量见下方「未对比」筛选） */}
        {skippedCount > 0 && (
          <Alert variant="info" className="mb-3.5">
            <Info />
            <AlertDescription>未传招标文件，需对照招标文件的检查已跳过；补传招标文件后重新体检即可完成对比。</AlertDescription>
          </Alert>
        )}

        {/* 全面体检末尾附带的综合风险评分与自查门禁摘要（支持点击展开明细） */}
        {(attachedRisk || attachedSelfcheck) && (
          <div className="mb-4 flex flex-col gap-3">
            <div
              className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))]"
            >
              {attachedRisk && (
                <Alert
                  variant={
                    attachedRisk.veto || attachedRisk.risk_level === 'high'
                      ? 'danger'
                      : attachedRisk.risk_level === 'unrated' || attachedRisk.coverage_complete === false
                        ? 'warning'
                        : 'info'
                  }
                  layout="stacked"
                  className="gap-1.5"
                >
                  <AlertHeader>
                    <AlertTitle className="font-bold">
                      <span>
                        综合风险分：{attachedRisk.composite_score !== null && attachedRisk.composite_score !== undefined ? `${String(attachedRisk.composite_score)} 分（越低越安全）` : '未评级（必检项未评估完成）'}
                        {attachedRisk.veto ? ' · 已触发一票否决' : ''}
                      </span>
                    </AlertTitle>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => toggleExpand('__attached_risk')}
                      aria-expanded={isRiskExpanded}
                      className="h-6 px-2 py-0 text-xs"
                    >
                      {isRiskExpanded ? '收起风评明细' : '展开风评明细'}
                    </Button>
                  </AlertHeader>
                  {Array.isArray(attachedRisk.veto_reasons) && attachedRisk.veto_reasons.length > 0 && (
                    <div className="text-xs">否决原因：{attachedRisk.veto_reasons.map((r) => humanizeCheckText(String(r))).join('；')}</div>
                  )}
                </Alert>
              )}
              {attachedSelfcheck && (
                <Alert variant={attachedSelfcheck.can_submit ? 'success' : 'warning'} layout="stacked" className="gap-1.5">
                  <AlertHeader>
                    <AlertTitle className="font-bold">
                      <span>
                        20 项废标自查：{attachedSelfcheck.can_submit ? '自动项全部通过，可准备投递' : '存在阻断或未完成评估项，暂不建议直接投递'}
                      </span>
                    </AlertTitle>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => toggleExpand('__attached_selfcheck')}
                      aria-expanded={isSelfcheckExpanded}
                      className="h-6 px-2 py-0 text-xs"
                    >
                      {isSelfcheckExpanded ? '收起自查清单' : '展开 20 项自查'}
                    </Button>
                  </AlertHeader>
                  {Array.isArray(attachedSelfcheck.blocking_reasons) && attachedSelfcheck.blocking_reasons.length > 0 && (
                    <div className="text-xs">
                      阻断原因：{attachedSelfcheck.blocking_reasons.slice(0, 3).map((r) => humanizeCheckText(String(r))).join('；')}
                    </div>
                  )}
                </Alert>
              )}
            </div>

            {attachedRisk && isRiskExpanded && (
              <div className="rounded-lg border bg-muted/20 p-3 md:p-4">
                <StructuredCheckView
                  key={`${viewKeyPrefix}-attached-risk`}
                  raw={attachedRisk}
                  checkType="riskScore"
                  compact
                />
              </div>
            )}

            {attachedSelfcheck && isSelfcheckExpanded && (
              <div className="rounded-lg border bg-muted/20 p-3 md:p-4">
                <StructuredCheckView
                  key={`${viewKeyPrefix}-attached-selfcheck`}
                  raw={attachedSelfcheck}
                  checkType="selfcheck"
                  compact
                  onSaveSelfcheckManual={checkMode === 'project' ? handleSaveSelfcheckManual : undefined}
                  onRerunSelfcheckMissing={checkMode === 'project' ? handleRerunSelfcheckMissing : undefined}
                  selfcheckBusy={selfcheckBusy}
                  onJumpToChapter={canJumpToProjectChapter ? handleJumpToChapterFromCheckItem : undefined}
                />
              </div>
            )}
          </div>
        )}

        {/* 汇总 KPI 卡（未评估/执行异常绝不混入通过项） */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 mb-4">
          <KpiCard
            label="已评估通过"
            value={passCount}
            icon={<CheckCircle2 />}
            tone="success"
            valueTone={passCount > 0 ? 'success' : undefined}
          />
          <KpiCard
            label="中风险 / 警告"
            value={mediumCount}
            icon={<AlertTriangle />}
            tone={mediumCount > 0 ? 'warning' : 'neutral'}
            valueTone={mediumCount > 0 ? 'warning' : undefined}
          />
          <KpiCard
            label="高风险 / 存在问题"
            value={failCount}
            icon={<XCircle />}
            tone={failCount > 0 ? 'danger' : 'neutral'}
            valueTone={failCount > 0 ? 'danger' : undefined}
          />
          {(errorCount + unevaluatedCount) > 0 && (
            <KpiCard
              label="未评估 / 执行异常"
              value={errorCount + unevaluatedCount}
              icon={<Info />}
              tone="warning"
              valueTone="warning"
            />
          )}
          {notApplicableCount > 0 && (errorCount + unevaluatedCount) === 0 && (
            <KpiCard
              label="不适用项"
              value={notApplicableCount}
              icon={<Info />}
              tone="neutral"
            />
          )}
        </div>

        {/* 顶部筛选与展开控制栏 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3 mb-3">
          <ToggleGroup
            type="single"
            variant="segmented"
            size="sm"
            rovingFocus={false}
            aria-label="审查项风险筛选"
            value={fullCheckFilter}
            onValueChange={(next) => {
              // 再次点击已选中项时 Radix 给出空值，筛选始终保持一个取值
              if (next) setFullCheckFilter(next as typeof fullCheckFilter);
            }}
          >
            <ToggleGroupItem value="all">
              <span>全部检查项</span>
              <TabsCount>{checkItems.length}</TabsCount>
            </ToggleGroupItem>
            <ToggleGroupItem value="risk">
              <span>仅看风险 / 异常项</span>
              <TabsCount>{abnormalItems.length}</TabsCount>
            </ToggleGroupItem>
            {skippedCount > 0 && (
              <ToggleGroupItem value="skipped">
                <span>未对比</span>
                <TabsCount>{skippedCount}</TabsCount>
              </ToggleGroupItem>
            )}
          </ToggleGroup>
          <div className="flex flex-wrap items-center gap-2.5 md:gap-2">
            {abnormalItems.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={expandAllAbnormal}
              >
                展开全部风险项
              </Button>
            )}
            {Object.values(expandedChecks).some(Boolean) && (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={collapseAll}
              >
                全部收起
              </Button>
            )}
          </div>
        </div>

        {/* 可展开的检查项列表（左侧 3px 严重度色条） */}
        {visibleItems.length > 0 ? (
          <div className="flex flex-col gap-2.5">
            {visibleItems.map((item) => {
              const isExpanded = Boolean(expandedChecks[item.key]);
              // 左侧色条与状态徽章共用同一色调（未对比为中性灰）
              const itemTone: Tone = item.isSkippedNoTender || item.isNotApplicable
                ? 'neutral'
                : !item.success || item.isUnevaluated
                  ? 'warning'
                  : item.isHigh
                    ? 'danger'
                    : item.isMedium
                      ? 'warning'
                      : 'success';
              const badgeText = item.isSkippedNoTender
                ? '未对比'
                : !item.success
                  ? '执行异常'
                  : item.isUnevaluated
                    ? '未评估'
                    : item.isNotApplicable
                      ? '不适用'
                      : item.isHigh
                        ? '高风险'
                        : item.isMedium
                          ? '中风险 / 警告'
                          : '通过';

              return (
                <Collapsible
                  key={item.key}
                  open={isExpanded}
                  onOpenChange={() => toggleExpand(item.key)}
                  className={cn(
                    'overflow-hidden rounded-lg border border-l-3 bg-card shadow-xs',
                    toneBorderL[itemTone],
                    item.isSkippedNoTender ? 'opacity-85' : 'opacity-100',
                  )}
                >
                  <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-auto w-full justify-between gap-2 rounded-none bg-card p-3 text-left font-normal whitespace-normal max-md:flex-wrap md:gap-3 md:px-4 md:py-3.5 data-[state=open]:bg-muted/50 hover:not-disabled:bg-muted/50"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2.5">
                      {isExpanded ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
                      {item.isSkippedNoTender || item.isNotApplicable ? (
                        <Info className="size-4 shrink-0 text-muted-foreground/70" />
                      ) : !item.success || item.isUnevaluated ? (
                        <AlertTriangle className="size-4 shrink-0 text-warning" />
                      ) : item.isHigh ? (
                        <XCircle className="size-4 shrink-0 text-destructive" />
                      ) : item.isMedium ? (
                        <AlertTriangle className="size-4 shrink-0 text-warning" />
                      ) : (
                        <CheckCircle2 className="size-4 shrink-0 text-success" />
                      )}
                      <span className="shrink text-sm font-semibold text-foreground md:shrink-0">
                        {item.label}
                      </span>
                      {item.brief && (
                        <span className="truncate text-xs text-muted-foreground">
                          {item.brief}
                        </span>
                      )}
                    </span>
                    <Badge variant={itemTone} className="shrink-0">
                      {badgeText}
                    </Badge>
                  </Button>
                  </CollapsibleTrigger>

                  <CollapsibleContent className="min-w-0 max-w-full border-t border-t-border bg-muted/20 p-3 md:px-5 md:py-4">
                    <StructuredCheckView
                      key={`${viewKeyPrefix}-${item.key}`}
                      raw={item.rawEntry}
                      checkType={item.key}
                      compact
                      onJumpToChapter={canJumpToProjectChapter ? handleJumpToChapterFromCheckItem : undefined}
                    />
                  </CollapsibleContent>
                </Collapsible>
              );
            })}
          </div>
        ) : (
          <Alert variant="success">
            <CheckCircle2 />
            <AlertDescription>
              {fullCheckFilter === 'risk'
                ? '已执行的检查项均未发现高风险或执行异常！'
                : '当前筛选条件下无检查项。'}
            </AlertDescription>
          </Alert>
        )}
      </div>
    );
  };

  const renderSingleCheckResult = (raw: Record<string, unknown>, checkType: CheckType) => (
    <StructuredCheckView
      key={`${checkMode === 'project' ? (selectedProjectId || 'no-project') : 'upload'}-${checkType}-${reportMeta?.reportId || reportMeta?.createdAt || 'live'}`}
      raw={raw}
      checkType={checkType}
      onSaveSelfcheckManual={checkMode === 'project' ? handleSaveSelfcheckManual : undefined}
      onRerunSelfcheckMissing={checkMode === 'project' ? handleRerunSelfcheckMissing : undefined}
      selfcheckBusy={selfcheckBusy}
      onJumpToChapter={canJumpToProjectChapter ? handleJumpToChapterFromCheckItem : undefined}
    />
  );

  const activeCheckOption = checkOptions.find((o) => o.key === activeCheck);
  const effectiveLoading = loading || isBgSingleCheckRunning;
  const runDisabled =
    effectiveLoading ||
    (checkMode === 'project' && !selectedProjectId) ||
    (checkMode === 'upload' && !bidFile) ||
    (checkMode === 'upload' && needsTenderCheck(activeCheck) && !tenderFile);

  const scenarioGroups: Array<{
    key: string;
    title: string;
    subtitle: string;
    items: Array<{ key: CheckType; label: string }>;
  }> = [
    {
      key: 'redline',
      title: '废标与参数红线',
      subtitle: '排查废标条款、★ 强制 / ▲ 重要参数与废标自查清单',
      items: [
        { key: 'disqualification', label: '废标项检查' },
        { key: 'mandatoryReq', label: '★▲参数对照' },
        { key: 'selfcheck', label: '废标自查清单' },
      ],
    },
    {
      key: 'pricing',
      title: '报价核查',
      subtitle: '最高限价、大小写金额、算术与报价逻辑闭环',
      items: [
        { key: 'pricing', label: '报价核查' },
        { key: 'pricingLogic', label: '报价逻辑闭环' },
      ],
    },
    {
      key: 'qual_sign',
      title: '资质与签章',
      subtitle: '资质证书有效期、保证金与签章形式要件',
      items: [
        { key: 'qualification', label: '资质核查' },
        { key: 'signature', label: '签章核查' },
        { key: 'deposit', label: '保证金核查' },
      ],
    },
    {
      key: 'dup_text',
      title: '查重与文本',
      subtitle: '跨章节一致性、标书查重与文本错别字质检',
      items: [
        { key: 'consistency', label: '一致性校验' },
        { key: 'duplicate', label: '标书查重' },
        { key: 'aiTextCheck', label: '文本质量检查' },
      ],
    },
  ];

  // 分析当前审查结果是否存在高风险/问题，用于驱动「前往投标生成修改」闭环引导
  const resultRiskSummary = (() => {
    if (!results || typeof results !== 'object') {
      return { hasHighRisk: false, hasAnyIssues: false };
    }
    if (resultCheckType === 'fullCheck') {
      const fullObj = results as Record<string, unknown>;
      let hasHighRisk = Boolean(fullObj.has_critical);
      let hasAnyIssues =
        hasHighRisk ||
        fullObj.can_release === false ||
        fullObj.coverage_complete === false ||
        fullObj.risk_level === 'unrated';
      const riskObj = fullObj.risk_score as Record<string, unknown> | undefined;
      if (riskObj && typeof riskObj === 'object') {
        const rl = String(riskObj.risk_level || '').toLowerCase();
        if (riskObj.veto === true || rl === 'high' || rl === 'critical') {
          hasHighRisk = true;
          hasAnyIssues = true;
        } else if (rl === 'medium') {
          hasAnyIssues = true;
        }
      }
      const scObj = fullObj.selfcheck as Record<string, unknown> | undefined;
      if (scObj && typeof scObj === 'object' && scObj.can_submit === false) {
        hasAnyIssues = true;
        if (Number(scObj.failed_items || 0) > 0) hasHighRisk = true;
      }
      const dataMap = fullObj.data;
      if (dataMap && typeof dataMap === 'object' && !Array.isArray(dataMap)) {
        for (const [k, v] of Object.entries(dataMap as Record<string, unknown>)) {
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
          const entry = v as Record<string, unknown>;
          if (isSkippedMissingTenderEntry(entry)) continue;
          if (entry.success === false) {
            hasAnyIssues = true;
            continue;
          }
          const inner = (entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data))
            ? (entry.data as Record<string, unknown>)
            : {};
          const rl = strVal(inner, 'risk_level', 'overall_risk').toLowerCase();
          const norm = normalizeCompareRows(inner, k);
          const hasFailRow =
            (norm.mode === 'compare' && norm.rows.some((r) => r.bucket === 'fail')) ||
            (norm.mode === 'consistency' && norm.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'inconsistent'));
          const hasWarnRow =
            (norm.mode === 'compare' && norm.rows.some((r) => r.bucket === 'partial')) ||
            (norm.mode === 'consistency' && norm.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'warning'));
          if (rl === 'high' || rl === 'critical' || inner.has_critical_issues === true || inner.disqualification_risk === true || hasFailRow) {
            hasHighRisk = true;
            hasAnyIssues = true;
          } else if (rl === 'medium' || hasWarnRow) {
            hasAnyIssues = true;
          }
        }
      }
      return { hasHighRisk, hasAnyIssues };
    }

    const { payload } = unwrapCheckPayload(results);
    const rl = strVal(payload, 'risk_level', 'overall_risk').toLowerCase();
    const norm = normalizeCompareRows(payload, resultCheckType);
    const hasFailRow =
      (norm.mode === 'compare' && norm.rows.some((r) => r.bucket === 'fail')) ||
      (norm.mode === 'consistency' && norm.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'inconsistent'));
    const hasWarnRow =
      (norm.mode === 'compare' && norm.rows.some((r) => r.bucket === 'partial')) ||
      (norm.mode === 'consistency' && norm.consistencyRows.some((c) => strVal(c, 'status').toLowerCase() === 'warning'));
    const hasHighRisk =
      rl === 'high' ||
      rl === 'critical' ||
      payload.has_critical_issues === true ||
      payload.disqualification_risk === true ||
      payload.veto === true ||
      payload.can_submit === false ||
      hasFailRow ||
      (typeof payload.fit_score === 'number' && payload.fit_score < 60);
    const hasAnyIssues =
      hasHighRisk ||
      rl === 'medium' ||
      rl === 'unrated' ||
      rl === 'unknown' ||
      payload.evaluation_status === 'unevaluated' ||
      payload.can_release === false ||
      hasWarnRow ||
      (typeof payload.fit_score === 'number' && payload.fit_score < 80);
    return { hasHighRisk, hasAnyIssues };
  })();

  const prevHasResultsRef = useRef(false);
  useEffect(() => {
    const hasNow = Boolean(results);
    if (hasNow && !prevHasResultsRef.current) {
      setSetupCollapsed(true);
    } else if (!hasNow && prevHasResultsRef.current) {
      setSetupCollapsed(false);
    }
    prevHasResultsRef.current = hasNow;
  }, [results]);

  const showCompactSetupBar = Boolean(results && setupCollapsed && !effectiveLoading);
  const isUploadFileLost = checkMode === 'upload' && !bidFile;
  const isUploadMissingTenderForActive =
    checkMode === 'upload' && Boolean(bidFile) && needsTenderCheck(activeCheck) && !tenderFile;
  // 折叠摘要条中的审查对象名称（项目名或文件名可能很长，单行省略并通过 title 展示全称）
  const compactSetupTargetName =
    checkMode === 'project'
      ? selectedProject?.name || '当前项目标书'
      : bidFile?.name || uploadFileHints.bidFileName || '本地上传文件';
  const isCurrentReportExporting = Boolean(
    reportMeta?.reportId && exportingKey?.startsWith(`${reportMeta.reportId}:`),
  );

  return (
    <PageContainer>
      {/* 统一独立工具页头 */}
      <PageHeader
        title="标书合规审查"
        description="交标前核查废标风险与响应完整性"
        actions={
          <>
          <PageHelpGuide moduleKey="check" />
          {checkMode === 'project' && selectedProjectId && (
            <Tooltip
              title="前往标书导出"
              content={
                !exportStepAccess.unlocked
                  ? exportStepAccess.disabledReason
                  : resultRiskSummary.hasHighRisk
                    ? '本次审查发现高风险项，建议先前往「投标生成」修改后再导出'
                    : '审查完成后导出正式 Word / PDF 标书'
              }
            >
              <Button
                variant={resultRiskSummary.hasHighRisk ? 'ghost' : 'secondary'}
                type="button"
                disabled={!exportStepAccess.unlocked}
                onClick={() => {
                  if (!exportStepAccess.unlocked) return;
                  if (selectedProjectId) setCurrentProject(selectedProjectId);
                  navigate('/export');
                }}
              >
                <span>前往标书导出</span>
                {exportStepAccess.unlocked ? <ArrowRight /> : <Lock />}
              </Button>
            </Tooltip>
          )}
          </>
        }
      />

      {/* 统一分段模式切换栏 */}

      <div className="flex flex-wrap items-center justify-between gap-2.5 md:gap-3">
        <ToggleGroup
          type="single"
          variant="segmented"
          rovingFocus={false}
          aria-label="标书审查模式"
          value={checkMode}
          onValueChange={(next) => {
            // 再次点击当前模式时 Radix 给出空值：仍按当前模式处理（清空错误并同步地址栏参数）
            handleSelectMode((next || checkMode) as CheckMode);
          }}
        >
          <Tooltip
            title="外部标书对比"
            content="上传线下投标与招标文件直接审查"
            wrapperClassName="shrink-0"
          >
            <ToggleGroupItem value="upload">
              <Upload />
              <span>外部标书对比</span>
            </ToggleGroupItem>
          </Tooltip>
          <Tooltip
            title="站内项目体检"
            content="直接读取当前项目的招标解读与生成章节"
            wrapperClassName="shrink-0"
          >
            <ToggleGroupItem value="project">
              <FolderOpen />
              <span>站内项目体检</span>
            </ToggleGroupItem>
          </Tooltip>
        </ToggleGroup>
      </div>

      {/* 站内模式未选项目时：展示清晰的二选一引导卡，不再铺开一整页禁用表单 */}
      {checkMode === 'project' && !selectedProjectId ? (
        <Card asChild className="gap-4 px-4 md:px-5">
        <section aria-label="选择项目引导">
          <div className="flex items-start gap-3">
            <div
              className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"
            >
              <FolderOpen className="size-5" />
            </div>
            <div className="min-w-0 self-center">
              <h3 className="m-0 text-lg font-bold text-foreground">
                请先选择要审查的投标项目
              </h3>
            </div>
          </div>

          <div
            className="grid grid-cols-1 gap-3 md:grid-cols-2"
          >
            <div
              className="flex flex-col justify-between gap-3 rounded-lg border border-primary-border bg-primary-soft/50 px-4 py-3.5"
            >
              <div>
                <div className="text-base font-semibold text-foreground">方式一：审查站内投标项目</div>
                <div className="mt-1 text-xs leading-normal text-muted-foreground">
                  读取项目的招标解读与已生成章节，保留历史报告。
                </div>
              </div>
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  onClick={() => navigate('/dashboard')}
                >
                  <FolderOpen />
                  <span>前往工作台选择 / 新建项目</span>
                  <ArrowRight />
                </Button>
              </div>
            </div>

            <div
              className="flex flex-col justify-between gap-3 rounded-lg border bg-muted/50 px-4 py-3.5"
            >
              <div>
                <div className="text-base font-semibold text-foreground">方式二：外部标书对比</div>
                <div className="mt-1 text-xs leading-normal text-muted-foreground">
                  无需建项，上传本地标书即可审查。
                </div>
              </div>
              <div>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => handleSelectMode('upload')}
                >
                  <Upload />
                  <span>切换到外部标书对比</span>
                </Button>
              </div>
            </div>
          </div>

          {projects.filter((p) => p.status !== 'archived').length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-t-border pt-3">
              <span className="text-xs text-muted-foreground">快速选择已有项目：</span>
              {projects
                .filter((p) => p.status !== 'archived')
                .slice(0, 5)
                .map((p) => (
                  <Button
                    variant="secondary"
                    size="sm"
                    key={p.id}
                    type="button"
                    onClick={() => setCurrentProject(p.id)}
                    className="max-w-60"
                  >
                    <span className="truncate">{p.name}</span>
                  </Button>
                ))}
            </div>
          )}
        </section>
        </Card>
      ) : showCompactSetupBar ? (
        /* 已有审查结果时支持将配置区折叠为单行摘要条，让审查报告直接呈现于首屏 */
        <Card asChild size="sm" className="px-3.5 data-[size=sm]:gap-2 md:px-4.5">
        <section aria-label="审查配置摘要">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex min-w-0 flex-[1_1_200px] items-center gap-2 text-xs">
              <ShieldCheck className="size-4 shrink-0 text-primary" />
              <span className="shrink-0 text-muted-foreground">审查对象：</span>
              <strong
                className="min-w-0 truncate text-foreground"
                title={compactSetupTargetName}
              >
                {compactSetupTargetName}
              </strong>
            </div>
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => setSetupCollapsed(false)}
              >
                <ChevronRight />
                <span>展开修改范围 / 文件</span>
              </Button>
              {isUploadFileLost || isUploadMissingTenderForActive ? (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  onClick={() => setSetupCollapsed(false)}
                >
                  <Upload />
                  <span>{isUploadFileLost ? '重新选择文件' : '补充招标文件'}</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  type="button"
                  disabled={runDisabled}
                  onClick={() => void handleCheck()}
                >
                  <ShieldCheck />
                  <span>重新执行检查</span>
                </Button>
              )}
            </div>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Badge variant="primary">
              {activeCheckOption?.label || getReportTypeLabel(activeCheck)}
            </Badge>
          </div>
        </section>
        </Card>
      ) : (
      <>
      {/* 审查对象上下文 / 文件上传区 */}
      {checkMode === 'upload' && (
        <Card asChild className="gap-3.5 px-4 md:px-5">
        <section aria-label="上传待审查标书文件">
          <SectionHeader
            icon={<Upload />}
            title="上传标书文件"
            actions={
              !bidFile && (uploadFileHints.bidFileName || uploadFileHints.tenderFileName) ? (
                <span className="text-xs text-muted-foreground">
                  {`上次审查：${uploadFileHints.bidFileName || '未记录'}${uploadFileHints.tenderFileName ? ` / ${uploadFileHints.tenderFileName}` : ''}，重跑需重新选择文件`}
                </span>
              ) : undefined
            }
          />
          <div
            className="grid grid-cols-1 gap-3 md:grid-cols-2 md:gap-4"
          >
            {renderUploadZone('bid', '投标文件', bidFile, handleSetBidFile, bidFileRef, '.docx,.doc,.wps,.pdf,.txt,.md', true)}
            {renderUploadZone('tender', '招标文件（对比类检查必传）', tenderFile, handleSetTenderFile, tenderFileRef, '.docx,.doc,.wps,.pdf,.txt,.md', false)}
          </div>
          {bidFile && !tenderFile && (
            <Alert variant="info">
              <Info />
              <AlertDescription>
                未传招标文件：全面体检只做标书自检（一致性校验、标书查重、文本质量检查），其余需对照招标文件的检查暂不可选。
              </AlertDescription>
            </Alert>
          )}
        </section>
        </Card>
      )}

      {checkMode === 'project' && selectedProject && (
        <Card asChild className="gap-3 px-4 md:px-5">
        <section aria-label="当前检查的投标项目">
          <SectionHeader
            icon={<FolderOpen />}
            title="当前检查的投标项目"
            titleExtra={
              <Badge variant="success" title={`当前项目：${selectedProject.name}`}>
                <span className="min-w-0 truncate">当前项目：{selectedProject.name}</span>
              </Badge>
            }
          />

          {/* A1：显式审查定稿来源展示与手动切换区（绝不因编辑章节静默切换，来源失效明确提示重选） */}
          <div className="rounded-lg border bg-muted/35 px-3.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-foreground">当前审查定稿来源：</span>
                {bidSourceLoading && !bidSourceInfo ? (
                  <Badge variant="neutral">加载中...</Badge>
                ) : bidSourceInfo?.status === 'valid' && bidSourceInfo.effective ? (
                  <>
                    <Badge variant={bidSourceInfo.effective.source === 'upload' ? 'primary' : 'success'}>
                      {bidSourceInfo.effective.source === 'upload'
                        ? `外部上传定稿 · ${bidSourceInfo.effective.filename || '已上传定稿'}`
                        : `站内生成章节（${bidSourceInfo.available.chapters.non_empty_count} 章）`}
                    </Badge>
                    {bidSourceInfo.effective.content_sha256 && (
                      <span className="font-mono text-muted-foreground" title={`SHA-256: ${bidSourceInfo.effective.content_sha256}`}>
                        摘要 {bidSourceInfo.effective.content_sha256.slice(0, 10)}
                      </span>
                    )}
                    {bidSourceInfo.effective.source === 'upload' && (
                      <span className="text-muted-foreground">
                        （已固定，编辑站内章节不会自动切换）
                      </span>
                    )}
                  </>
                ) : bidSourceInfo?.status === 'invalid' || bidSourceInfo?.status === 'ambiguous' ? (
                  <Badge variant="danger">
                    {bidSourceInfo.status === 'ambiguous' ? '来源待显式选择' : '已选来源失效，需重新选择'}
                  </Badge>
                ) : (
                  <Badge variant="neutral">暂无可用投标正文</Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {bidSourceInfo?.available.chapters.available && (
                  <Button
                    variant={
                      bidSourceInfo.status === 'valid' && bidSourceInfo.effective?.source === 'chapters'
                        ? 'soft'
                        : 'secondary'
                    }
                    size="sm"
                    type="button"
                    disabled={
                      bidSourceSwitching ||
                      (bidSourceInfo.status === 'valid' && bidSourceInfo.effective?.source === 'chapters')
                    }
                    onClick={() => void handleSwitchBidSource('chapters')}
                  >
                    <span>
                      {bidSourceInfo.status === 'valid' && bidSourceInfo.effective?.source === 'chapters'
                        ? '当前：站内章节'
                        : '切换为站内章节'}
                    </span>
                  </Button>
                )}
                {(bidSourceInfo?.available.uploads || []).slice(0, 3).map((u) => {
                  const isCurrentUpload =
                    bidSourceInfo?.status === 'valid' &&
                    bidSourceInfo.effective?.source === 'upload' &&
                    bidSourceInfo.effective?.document_id === u.document_id;
                  return (
                    <Button
                      key={u.document_id}
                      variant={isCurrentUpload ? 'soft' : 'secondary'}
                      size="sm"
                      type="button"
                      disabled={bidSourceSwitching || isCurrentUpload}
                      onClick={() => void handleSwitchBidSource('upload', u.document_id)}
                      title={`${u.filename}（摘要 ${u.content_sha256.slice(0, 12)}）`}
                    >
                      <span className="max-w-44 truncate">
                        {isCurrentUpload ? `当前：${u.filename}` : `切换为：${u.filename}`}
                      </span>
                    </Button>
                  );
                })}
              </div>
            </div>
            {(bidSourceInfo?.status === 'invalid' || bidSourceInfo?.status === 'ambiguous') && bidSourceInfo.error && (
              <Alert variant="danger" size="sm" className="mt-2.5">
                <AlertTriangle />
                <AlertDescription>{bidSourceInfo.error}</AlertDescription>
              </Alert>
            )}
          </div>

          <Collapsible className="border-t border-dashed border-t-border pt-3">
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ml-2 h-auto min-h-7 px-2 py-1 text-left font-semibold whitespace-normal [&[data-state=open]>svg]:rotate-90"
              >
                <ChevronRight />
                <span>上传外部定稿覆盖项目章节正文（高级可选）</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-3">
              <div className="flex flex-wrap items-center gap-2.5 md:gap-2">
                <input
                  className="hidden"
                  ref={projectBidFileRef}
                  type="file"
                  accept=".docx,.doc,.wps,.pdf,.txt,.md"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] || null;
                    if (picked) setProjectBidFile(picked);
                    e.target.value = '';
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => projectBidFileRef.current?.click()}
                  disabled={!selectedProjectId || bidUploading}
                >
                  <Upload />
                  <span>{bidUploading ? '上传中...' : '选择投标定稿'}</span>
                </Button>
                {projectBidFile && (
                  <>
                    <span className="text-xs font-medium text-body">
                      {projectBidFile.name}
                    </span>
                    <Button
                      variant="soft"
                      size="sm"
                      type="button"
                      onClick={() => void handleUploadBid()}
                      disabled={bidUploading || bidClearing}
                    >
                      上传到项目
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setProjectBidFile(null);
                        if (projectBidFileRef.current) projectBidFileRef.current.value = '';
                      }}
                      className="text-destructive hover:not-disabled:text-destructive"
                    >
                      取消选择
                    </Button>
                  </>
                )}
                {confirmClearBid ? (
                  <div className="inline-flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-destructive">
                      删除项目中已上传的全部外部定稿？（删除后需显式重新选择定稿来源，不会静默回退）
                    </span>
                    <Button
                      variant="danger"
                      size="sm"
                      type="button"
                      onClick={() => void handleClearBidDocuments()}
                      disabled={bidClearing}
                    >
                      {bidClearing ? '删除中...' : '确认删除'}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      onClick={() => setConfirmClearBid(false)}
                      disabled={bidClearing}
                    >
                      取消
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setBidUploadMsg(null);
                      setConfirmClearBid(true);
                    }}
                    disabled={!selectedProjectId || bidUploading || bidClearing}
                    className="text-destructive hover:not-disabled:text-destructive"
                  >
                    <Trash2 />
                    <span>删除已上传外部定稿</span>
                  </Button>
                )}
              </div>
              <div className="mt-2 text-xs text-muted-foreground">
                {bidUploadMsg ? (
                  <span className={cn('font-medium', bidUploadMsg.type === 'success' ? 'text-success-strong' : 'text-destructive')}>
                    {bidUploadMsg.text}
                  </span>
                ) : (
                  '上传外部定稿后会自动锁定审查来源为该定稿；此后编辑站内章节不会自动切换，如需切回请点击上方「切换为站内章节」。'
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        </section>
        </Card>
      )}

      {/* 审查范围选择器：主界面聚焦「全面体检（推荐）」+ 4 个常用业务场景快捷组，20 项专项默认折叠 */}
      <Card asChild className="gap-3 px-4 md:px-5">
      <section aria-label="审查范围选择器">
        <SectionHeader
          icon={<ShieldCheck />}
          title="选择审查范围"
          titleExtra={
            results && !effectiveLoading ? (
              <Button
                variant="ghost"
                size="sm"
                type="button"
                onClick={() => setSetupCollapsed(true)}
                className="h-6 px-2 py-0 text-xs"
              >
                <ChevronDown />
                <span>收起配置区</span>
              </Button>
            ) : undefined
          }
        />

        {/* 推荐入口卡片：全面体检 */}
        {(() => {
          const fullOpt = checkOptions.find((o) => o.key === 'fullCheck');
          const isFullSelected = activeCheck === 'fullCheck';
          return (
            <Button
              type="button"
              variant="secondary"
              className={cn(
                'h-auto w-full justify-between gap-3.5 rounded-lg px-4 py-3.5 text-left font-normal whitespace-normal shadow-none',
                isFullSelected
                  ? 'border-[1.5px] border-primary bg-primary-soft/50 ring-[3px] ring-ring/10 hover:not-disabled:border-primary hover:not-disabled:bg-primary-soft/50'
                  : 'border-border hover:not-disabled:border-input hover:not-disabled:bg-card',
              )}
              onClick={() => handleSelectActiveCheck('fullCheck')}
            >
              <div className="flex min-w-0 flex-col gap-1">
                <span className={cn('text-base font-bold', isFullSelected ? 'text-primary' : 'text-foreground')}>
                  全面体检（推荐）
                </span>
                <span className="text-xs leading-normal text-muted-foreground">
                  {fullOpt?.description}
                </span>
              </div>
              <span
                className={cn('size-3.75 shrink-0 rounded-full bg-card', isFullSelected ? 'border-[4.5px] border-primary' : 'border-[1.5px] border-input')}
                aria-hidden="true"
              />
            </Button>
          );
        })()}

        {/* 4 个常用业务场景快捷组 */}
        <div
          className="grid grid-cols-1 gap-2.5 md:grid-cols-2"
        >
          {scenarioGroups.map((group) => {
            const allNeedTender = group.items.every((it) => needsTenderCheck(it.key));
            const groupLocked = checkMode === 'upload' && !tenderFile && allNeedTender;
            const hasSelectedChild = group.items.some((it) => it.key === activeCheck);

            return (
              <div
                className={cn('flex flex-col gap-2 rounded-lg px-3.5 py-3', hasSelectedChild ? 'border-[1.5px] border-primary' : 'border', hasSelectedChild ? 'bg-primary-soft/50' : groupLocked ? 'bg-muted/50' : 'bg-card', groupLocked ? 'opacity-72' : 'opacity-100')}
                key={group.key}
              >
                <span className={cn('text-sm font-semibold', hasSelectedChild ? 'text-primary' : 'text-foreground')}>
                  {group.title}
                </span>
                <div className="text-xs leading-normal text-muted-foreground">
                  {group.subtitle}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-1.5">
                  {group.items.map((item) => {
                    const itemDisabled = checkMode === 'upload' && needsTenderCheck(item.key) && !tenderFile;
                    const isCurrent = activeCheck === item.key;
                    return (
                      <Tooltip key={item.key} disabled={!itemDisabled} content={itemDisabled ? '需上传招标文件' : ''}>
                        <Button
                          variant={isCurrent ? 'soft' : 'secondary'}
                          size="sm"
                          type="button"
                          disabled={itemDisabled}
                          onClick={() => { if (!itemDisabled) handleSelectActiveCheck(item.key); }}
                          className="h-7 px-2.5 py-0 text-xs"
                        >
                          <span>{item.label}</span>
                        </Button>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* 20 项专项检查默认折叠，按需展开 */}
        <Collapsible
          open={showSpecialistGrid}
          onOpenChange={setShowSpecialistGrid}
          className="overflow-hidden rounded-lg border bg-muted/50"
        >
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              className="h-auto w-full justify-start gap-2 rounded-none px-3.5 py-2.5 text-left whitespace-normal hover:not-disabled:bg-muted"
            >
              {showSpecialistGrid ? (
                <ChevronDown className="size-3.5 text-primary" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" />
              )}
              <span className="text-sm font-semibold text-foreground">
                按专项检查（20 项）
              </span>
            </Button>
          </CollapsibleTrigger>

          <CollapsibleContent>
            <div
              className="flex flex-col gap-4 border-t border-t-border bg-card p-3.5"
            >
              {checkGroups.map((group) => {
                const groupOptions = group.keys
                  .filter((k) => k !== 'fullCheck')
                  .map((k) => checkOptions.find((o) => o.key === k))
                  .filter((o): o is CheckOption => Boolean(o));

                return (
                  <div key={group.key}>
                    <div className="mb-2.5 flex flex-wrap items-baseline gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {group.title}
                      </span>
                      <span className="text-xs text-muted-foreground">
                        {group.subtitle}（{groupOptions.length} 项）
                      </span>
                    </div>

                    <div
                      className="grid grid-cols-1 gap-2.5 md:grid-cols-[repeat(auto-fill,minmax(min(100%,212px),1fr))]"
                    >
                      {groupOptions.map((opt) => {
                        const disabled = checkMode === 'upload' && needsTenderCheck(opt.key) && !tenderFile;
                        const isSelected = activeCheck === opt.key;

                        return (
                          <Tooltip
                            key={opt.key}
                            display="block"
                            wrapperClassName="h-full"
                            disabled={!disabled}
                            content={disabled ? '需上传招标文件' : ''}
                          >
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={disabled}
                            onClick={() => { if (!disabled) handleSelectActiveCheck(opt.key); }}
                            className={cn(
                              'h-full w-full flex-col items-start justify-start gap-1 rounded-md px-3.5 py-3 text-left font-normal whitespace-normal shadow-none',
                              isSelected
                                ? 'border-[1.5px] border-primary bg-primary-soft/50 ring-[3px] ring-ring/10 hover:not-disabled:border-primary hover:not-disabled:bg-primary-soft/50'
                                : disabled
                                  ? 'border-border bg-muted/50'
                                  : 'border-border hover:not-disabled:border-input hover:not-disabled:bg-card',
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-2">
                              <span
                                className={cn('text-sm font-semibold', isSelected ? 'text-primary' : disabled ? 'text-muted-foreground' : 'text-foreground')}
                              >
                                {opt.label}
                              </span>
                              <span
                                className={cn('size-3.25 shrink-0 rounded-full bg-card', isSelected ? 'border-4 border-primary' : 'border-[1.5px] border-input')}
                                aria-hidden="true"
                              />
                            </div>
                            <div className="text-xs leading-normal text-muted-foreground">
                              {opt.description}
                            </div>
                          </Button>
                          </Tooltip>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </CollapsibleContent>
        </Collapsible>

        {/* 底部统一主行动栏（按钮文案已含所选审查项） */}
        <div
          className="mt-0.5 flex flex-wrap items-center justify-end gap-2.5 border-t border-t-border pt-3.5 md:gap-3"
        >
          <Tooltip
            wrapperClassName="max-md:w-full"
            disabled={!isUploadMissingTenderForActive}
            content={isUploadMissingTenderForActive ? '需上传招标文件' : ''}
          >
            <Button
              variant="primary"
              size="lg"
              type="button"
              onClick={() => {
                setShowSpecialistGrid(false);
                void handleCheck();
              }}
              disabled={runDisabled}
              className="max-md:w-full max-md:justify-center"
            >
              <ShieldCheck />
              <span>
                {effectiveLoading
                  ? '审查执行中...'
                  : activeCheck === 'fullCheck'
                    ? '开始全面体检'
                    : `执行专项审查 · ${activeCheckOption?.label || '检查'}`}
              </span>
            </Button>
          </Tooltip>
        </div>
      </section>
      </Card>
      </>
      )}

      {!taskProgress && isBgSingleCheckRunning && (
        <Card asChild className="px-4 md:px-5">
        <section aria-label="单项审查后台执行中">
          <div className="flex items-center gap-2 text-base font-semibold text-foreground">
            <Spinner aria-hidden="true" className="size-4 text-primary" />
            <span>
              专项审查「{currentSnapshot?.singleCheckLabel || activeCheckOption?.label || '合规检查'}」正在后台执行，完成后将自动回显结果...
            </span>
          </div>
        </section>
        </Card>
      )}

      {taskProgress && (
        <Card asChild className="gap-0 px-4 md:px-5">
        <section aria-label="检查任务进度">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-base font-semibold">
              <Spinner aria-hidden="true" className="size-4 text-primary" />
              <span>{taskProgress.title}后台执行中...</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="primary">
                {taskProgress.progress}% · 已耗时 {taskProgress.elapsed}s
              </Badge>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                disabled={cancellingTask}
                onClick={() => void handleCancelCheckTask()}
                className="text-destructive hover:not-disabled:text-destructive"
              >
                <X />
                <span>{cancellingTask ? '取消中...' : '取消检查'}</span>
              </Button>
            </div>
          </div>
          <Progress
            aria-label="检查任务进度"
            value={Math.min(100, Math.max(5, taskProgress.progress))}
            track="muted"
            className="mb-2"
          />
          <div className="text-xs text-muted-foreground">
            {taskProgress.message}
          </div>
        </section>
        </Card>
      )}

      {/* 中性提示条（用于取消检查任务、人工核销保存成功等非报错反馈） */}
      {notice && (
        <Alert variant="info">
          <Info />
          <AlertDescription>{notice}</AlertDescription>
          <AlertClose onClick={() => setNotice('')} />
        </Alert>
      )}

      {/* 异常报错条（附带清晰重试指引与操作按钮） */}
      {error && (
        <Alert variant="danger">
          <AlertTriangle />
          <AlertDescription>{errorSummary}</AlertDescription>
          {((!effectiveLoading && !runDisabled) || (checkMode === 'project' && selectedProjectId)) && (
            <AlertAction>
              {!effectiveLoading && !runDisabled && (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => void handleCheck()}
                >
                  <RefreshCw />
                  <span>重新检查</span>
                </Button>
              )}
              {checkMode === 'project' && selectedProjectId && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => void loadReports(selectedProjectId)}
                >
                  <span>刷新历史报告</span>
                </Button>
              )}
            </AlertAction>
          )}
          <AlertClose onClick={() => setError('')} aria-label="关闭报错" />
        </Alert>
      )}

      {/* C6 外部上传模式：上传修改稿继续复检（免重传招标书）与多轮回看面板 */}
      {checkMode === 'upload' && uploadSessionId && results && !effectiveLoading && (() => {
        const latestRound = uploadRounds.length > 0 ? uploadRounds[uploadRounds.length - 1] : null;
        const latestProblemChecks = latestRound
          ? resolveDefaultRecheckSelection(latestRound)
          : extractProblemCheckTypes(results, resultCheckType);
        const canUseTenderChecks = uploadHasTender || Boolean(recheckTenderFile);
        const actionableProblemChecks = canUseTenderChecks
          ? latestProblemChecks
          : latestProblemChecks.filter((k) => !needsTenderCheck(k));
        const actionableSelectedChecks = canUseTenderChecks
          ? recheckSelectedChecks
          : recheckSelectedChecks.filter((k) => !needsTenderCheck(k));

        return (
          <Card asChild className="min-w-0 max-w-full gap-3.5 px-4 md:px-5">
          <section aria-label="上传修改稿继续复检">
            <SectionHeader
              icon={<RefreshCw />}
              title="上传修改稿继续复检（免重传招标书）"
              titleExtra={
                <Badge variant={canUseTenderChecks ? 'success' : 'neutral'}>
                  {recheckTenderFile
                    ? `将替换为新招标书：${recheckTenderFile.name}`
                    : uploadSessionTenderName
                      ? `已缓存招标书：${uploadSessionTenderName}`
                      : uploadHasTender
                        ? '已缓存首轮招标书'
                        : '无招标书（仅标书自检）'}
                </Badge>
              }
              actions={
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  onClick={() => setShowReplaceRecheckTender((prev) => !prev)}
                >
                  <span>{showReplaceRecheckTender ? '收起招标书替换' : '替换招标书（可选）'}</span>
                </Button>
              }
            />

            {/* 本会话多轮记录标签（第 1 轮、第 2 轮... 可切换回看） */}
            {uploadRounds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="本会话复检轮次">
                <span className="text-xs font-medium text-muted-foreground">本会话轮次：</span>
                {uploadRounds.map((rd) => {
                  const isActiveRound = activeUploadRoundNo === rd.roundNo;
                  const scopeText =
                    rd.scope === 'targeted_recheck'
                      ? `定向 ${rd.checkTypes.length} 项`
                      : rd.scope === 'full_check'
                        ? '全量'
                        : getReportTypeLabel(rd.checkType);
                  const rdRisk = String((rd.results as Record<string, unknown>).risk_level || '').toLowerCase();
                  return (
                    <Button
                      key={rd.roundNo}
                      type="button"
                      role="tab"
                      aria-selected={isActiveRound}
                      variant={isActiveRound ? 'soft' : 'secondary'}
                      size="sm"
                      onClick={() => handleSelectUploadRound(rd.roundNo)}
                      className="h-auto gap-1.5 py-1 text-xs"
                      title={rd.bidFilename ? `标书：${rd.bidFilename}` : undefined}
                    >
                      <span className="font-semibold">第 {rd.roundNo} 轮</span>
                      <span className="text-muted-foreground">({scopeText})</span>
                      {rdRisk && (
                        <Badge variant={getRiskBadgeTone(rdRisk)} className="px-1.5 py-0 text-2xs">
                          {ENUM_ZH_LABELS[rdRisk] || rdRisk}
                        </Badge>
                      )}
                    </Button>
                  );
                })}
              </div>
            )}

            {/* 选择修改后的新版投标文件 */}
            <div className="flex flex-wrap items-center gap-2.5 rounded-lg border bg-muted/35 px-3.5 py-3">
              <input
                className="hidden"
                ref={recheckBidFileRef}
                type="file"
                accept=".docx,.doc,.wps,.pdf,.txt,.md"
                onChange={(e) => {
                  const picked = e.target.files?.[0] || null;
                  if (picked) {
                    setError('');
                    setRecheckBidFile(picked);
                  }
                  e.target.value = '';
                }}
              />
              <Button
                variant={recheckBidFile ? 'secondary' : 'primary'}
                size="sm"
                type="button"
                onClick={() => recheckBidFileRef.current?.click()}
              >
                <Upload />
                <span>{recheckBidFile ? '更换修改稿' : '选择修改后的新投标文件'}</span>
              </Button>
              {recheckBidFile ? (
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
                  <Badge variant="success" className="max-w-72">
                    <span className="truncate">{recheckBidFile.name}</span>
                  </Badge>
                  <span className="text-muted-foreground">
                    {(recheckBidFile.size / 1024).toFixed(1)} KB · 自动沿用本会话招标文件
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setRecheckBidFile(null);
                      if (recheckBidFileRef.current) recheckBidFileRef.current.value = '';
                    }}
                    className="h-6 px-1.5 text-destructive hover:not-disabled:text-destructive"
                  >
                    移除
                  </Button>
                </div>
              ) : (
                <span className="text-xs text-muted-foreground">
                  修改完废标点后直接上传修订稿 V2 / V3，系统自动复用首轮已解析招标正文并生成前后轮消缺对比。
                </span>
              )}
            </div>

            {showReplaceRecheckTender && (
              <div className="flex flex-wrap items-center gap-2.5 rounded-lg border border-dashed bg-muted/20 px-3.5 py-2.5 text-xs">
                <input
                  className="hidden"
                  ref={recheckTenderFileRef}
                  type="file"
                  accept=".docx,.doc,.wps,.pdf,.txt,.md"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] || null;
                    if (picked) setRecheckTenderFile(picked);
                    e.target.value = '';
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => recheckTenderFileRef.current?.click()}
                >
                  <Upload />
                  <span>{recheckTenderFile ? '重选招标书' : '上传新版招标书（可选）'}</span>
                </Button>
                {recheckTenderFile ? (
                  <>
                    <span className="font-medium text-foreground">{recheckTenderFile.name}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => {
                        setRecheckTenderFile(null);
                        if (recheckTenderFileRef.current) recheckTenderFileRef.current.value = '';
                      }}
                      className="h-6 px-1.5 text-destructive hover:not-disabled:text-destructive"
                    >
                      取消替换
                    </Button>
                  </>
                ) : (
                  <span className="text-muted-foreground">若招标文件发布了补遗/澄清，可在此上传新招标书覆盖缓存。</span>
                )}
              </div>
            )}

            {/* 快捷复检动作栏：一键复检上轮问题项 / 自定义多选 / 全量复检 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {actionableProblemChecks.length > 0 && (
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={!recheckBidFile || effectiveLoading}
                    onClick={() => void handleUploadRecheck('targeted', actionableProblemChecks)}
                  >
                    <RefreshCw />
                    <span>仅复检上轮问题项（{actionableProblemChecks.length}项）</span>
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setShowCustomRecheckPicker((prev) => !prev)}
                >
                  {showCustomRecheckPicker ? <ChevronDown /> : <ChevronRight />}
                  <span>自定义复检子项（已选 {actionableSelectedChecks.length} 项）</span>
                </Button>
                <Button
                  variant={actionableProblemChecks.length === 0 ? 'primary' : 'soft'}
                  size="sm"
                  type="button"
                  disabled={!recheckBidFile || effectiveLoading}
                  onClick={() => void handleUploadRecheck('full')}
                >
                  <ShieldCheck />
                  <span>全量复检（15 项 · 获取放行结论）</span>
                </Button>
              </div>
              {actionableProblemChecks.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  <span>上轮问题项：</span>
                  {actionableProblemChecks.slice(0, 6).map((ck) => (
                    <Badge key={ck} variant="warning" className="px-1.5 py-0 text-2xs">
                      {getReportTypeLabel(ck)}
                    </Badge>
                  ))}
                  {actionableProblemChecks.length > 6 && (
                    <span>等 {actionableProblemChecks.length} 项</span>
                  )}
                </div>
              )}
            </div>

            {/* 自定义多选复检子项网格 */}
            {showCustomRecheckPicker && (
              <div className="rounded-lg border bg-card p-3.5">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    勾选本轮要定向复检的子项（定向复检仅复核勾选子项，不替代全量放行门禁）：
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {actionableProblemChecks.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        className="h-6 px-2 text-xs"
                        onClick={() => setRecheckSelectedChecks(actionableProblemChecks)}
                      >
                        仅选问题项
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="h-6 px-2 text-xs"
                      onClick={() =>
                        setRecheckSelectedChecks(
                          canUseTenderChecks
                            ? [...TARGETABLE_RECHECK_CHECKS]
                            : TARGETABLE_RECHECK_CHECKS.filter((k) => !needsTenderCheck(k)),
                        )
                      }
                    >
                      全选
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className="h-6 px-2 text-xs"
                      onClick={() => setRecheckSelectedChecks([])}
                    >
                      清空
                    </Button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-5">
                  {TARGETABLE_RECHECK_CHECKS.map((ck) => {
                    const disabled = !canUseTenderChecks && needsTenderCheck(ck);
                    const checked = actionableSelectedChecks.includes(ck);
                    const isProblem = actionableProblemChecks.includes(ck);
                    return (
                      <label
                        key={ck}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors',
                          disabled
                            ? 'cursor-not-allowed bg-muted/50 text-muted-foreground opacity-65'
                            : checked
                              ? 'border-primary bg-primary-soft/40 text-foreground'
                              : 'border-border bg-card text-body hover:bg-muted/40',
                        )}
                      >
                        <Checkbox
                          checked={checked}
                          disabled={disabled}
                          onCheckedChange={() => {
                            if (!disabled) {
                              setRecheckSelectedChecks((prev) => toggleRecheckCheckType(prev, ck));
                            }
                          }}
                        />
                        <span className="min-w-0 flex-1 truncate">{getReportTypeLabel(ck)}</span>
                        {isProblem && (
                          <span className="size-1.5 shrink-0 rounded-full bg-destructive" title="上轮存在问题" />
                        )}
                      </label>
                    );
                  })}
                </div>
                <div className="mt-3 flex justify-end">
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    disabled={!recheckBidFile || actionableSelectedChecks.length === 0 || effectiveLoading}
                    onClick={() => void handleUploadRecheck('targeted', actionableSelectedChecks)}
                  >
                    <RefreshCw />
                    <span>执行定向复检（已选 {actionableSelectedChecks.length} 项）</span>
                  </Button>
                </div>
              </div>
            )}
          </section>
          </Card>
        );
      })()}

      {results && (() => {
        const activeComparison =
          normalizeRevisionComparison(results) ||
          (checkMode === 'project' ? projectComparison : null);

        return (
        <Card asChild className="min-w-0 max-w-full gap-3.5 px-4 md:px-5">
        <section ref={resultsSectionRef} aria-label="审查结果详情">
          <SectionHeader
            title={`检查结果 · ${reportMeta?.typeLabel || checkOptions.find(o => o.key === resultCheckType)?.label || getReportTypeLabel(resultCheckType)}`}
            actions={
              <>
                {checkMode === 'project' && selectedProjectId && (
                  <Tooltip
                    title="前往投标生成修改"
                    content={
                      generateStepAccess.unlocked
                        ? '根据审查发现的问题，前往投标生成页修改对应章节正文'
                        : generateStepAccess.disabledReason
                    }
                  >
                    <Button
                      type="button"
                      variant={resultRiskSummary.hasHighRisk ? 'primary' : resultRiskSummary.hasAnyIssues ? 'soft' : 'secondary'}
                      size="sm"
                      disabled={!generateStepAccess.unlocked}
                      onClick={() => {
                        if (!generateStepAccess.unlocked) return;
                        setCurrentProject(selectedProjectId);
                        navigate('/generate?tab=generate');
                      }}
                    >
                      <Edit3 />
                      <span>去修改</span>
                      {generateStepAccess.unlocked ? <ArrowRight /> : <Lock />}
                    </Button>
                  </Tooltip>
                )}

                {checkMode === 'project' && reportMeta?.reportId && (() => {
                  const currentReportId = reportMeta.reportId;
                  const menuKey = `current:${currentReportId}`;
                  return (
                    <DropdownMenu
                      open={openExportMenu === menuKey}
                      onOpenChange={(open) => setOpenExportMenu(open ? menuKey : null)}
                    >
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          disabled={Boolean(exportingKey)}
                        >
                          {isCurrentReportExporting ? <Spinner aria-hidden="true" /> : <Download />}
                          <span>{isCurrentReportExporting ? '导出中...' : '导出当前报告'}</span>
                          <ChevronDown />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-39">
                        <DropdownMenuItem
                          disabled={Boolean(exportingKey)}
                          onSelect={() => void handleExportReport(currentReportId, 'pdf')}
                        >
                          <Download />
                          <span>PDF 报告</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={Boolean(exportingKey)}
                          onSelect={() => void handleExportReport(currentReportId, 'html')}
                        >
                          <Download />
                          <span>HTML 网页报告</span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={Boolean(exportingKey)}
                          onSelect={() => void handleExportReport(currentReportId, 'markdown')}
                        >
                          <Download />
                          <span>Markdown 报告</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  );
                })()}
              </>
            }
            meta={
              <>
              {reportMeta && reportMeta.source !== 'live' && reportMeta.createdAt && (
                <Badge variant="neutral">
                  <span className="min-w-0 truncate">
                    生成于 {new Date(reportMeta.createdAt).toLocaleString()}
                  </span>
                </Badge>
              )}
              {(() => {
                const snap = extractBidSourceSnapshot(results);
                if (!snap) return null;
                const hashPart = snap.content_sha256 ? ` · ${snap.content_sha256.slice(0, 8)}` : '';
                const label =
                  snap.source === 'upload'
                    ? `外部定稿 · ${snap.filename || snap.document_id || '已上传定稿'}${hashPart}`
                    : `站内章节${hashPart}`;
                return (
                  <Badge
                    variant="primary"
                    title={`版本：${snap.version || '-'} | 摘要：${snap.content_sha256 || '-'}`}
                  >
                    <span className="min-w-0 truncate">{label}</span>
                  </Badge>
                );
              })()}
              {(results as Record<string, unknown>).source === 'upload' && !extractBidSourceSnapshot(results) && (
                <Badge
                  variant="neutral"
                  title={
                    typeof (results as Record<string, unknown>).bid_filename === 'string'
                      ? String((results as Record<string, unknown>).bid_filename)
                      : undefined
                  }
                >
                  <span className="min-w-0 truncate">
                    上传文件
                    {typeof (results as Record<string, unknown>).bid_filename === 'string' && ` · ${String((results as Record<string, unknown>).bid_filename)}`}
                  </span>
                </Badge>
              )}
              </>
            }
          />

          {/* C6 双模式通用「整改消缺对比横幅」 */}
          {activeComparison && activeComparison.has_previous && (() => {
            const bannerText = buildComparisonSummaryBannerText(activeComparison);
            const prevRoundNo = activeComparison.previous_round?.round_no;
            const currRoundNo = activeComparison.current_round?.round_no;
            const roundLabel =
              prevRoundNo && currRoundNo
                ? `第 ${String(prevRoundNo)} 轮 → 第 ${String(currRoundNo)} 轮`
                : activeComparison.comparison_mode === 'same_draft'
                  ? '同稿前后轮对比'
                  : '上一版定稿 → 当前定稿';
            const hasItemDetails =
              activeComparison.resolved_items.length > 0 ||
              activeComparison.remaining_items.length > 0;
            const bannerVariant =
              activeComparison.counts.regressed_checks > 0
                ? 'danger'
                : activeComparison.counts.persisting_checks > 0
                  ? 'warning'
                  : 'success';

            return (
              <Alert variant={bannerVariant} layout="stacked" className="gap-2">
                <AlertHeader>
                  <AlertTitle className="flex-wrap gap-2 text-sm font-bold">
                    <ArrowLeftRight className="size-4" />
                    <span>整改消缺对比</span>
                    <Badge variant="neutral" className="bg-card">{roundLabel}</Badge>
                    <span>{bannerText}</span>
                    {activeComparison.counts.newly_evaluated_checks > 0 && (
                      <Badge variant="primary">
                        新增评估 {activeComparison.counts.newly_evaluated_checks} 项
                      </Badge>
                    )}
                  </AlertTitle>
                  {hasItemDetails && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      onClick={() => setShowComparisonDetails((prev) => !prev)}
                      className="h-6 px-2 py-0 text-xs"
                    >
                      {showComparisonDetails ? <ChevronDown /> : <ChevronRight />}
                      <span>
                        {showComparisonDetails
                          ? '收起条目明细'
                          : `查看条目明细（已消缺 ${activeComparison.counts.resolved_items} / 待整改 ${activeComparison.counts.remaining_items}）`}
                      </span>
                    </Button>
                  )}
                </AlertHeader>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {activeComparison.resolved_checks.map((ck) => (
                    <Badge key={`res-${ck}`} variant="success">
                      已消缺：{getReportTypeLabel(ck)}
                    </Badge>
                  ))}
                  {activeComparison.persisting_checks.map((ck) => (
                    <Badge key={`per-${ck}`} variant="warning">
                      待优化：{getReportTypeLabel(ck)}
                    </Badge>
                  ))}
                  {activeComparison.regressed_checks.map((ck) => (
                    <Badge key={`reg-${ck}`} variant="danger">
                      新增风险：{getReportTypeLabel(ck)}
                    </Badge>
                  ))}
                  {activeComparison.not_rechecked_checks.length > 0 && (
                    <span className="text-muted-foreground">
                      · 本轮未重检 {activeComparison.not_rechecked_checks.length} 项（不视为新稿已通过）
                    </span>
                  )}
                </div>

                {showComparisonDetails && hasItemDetails && (
                  <div className="grid grid-cols-1 gap-2.5 border-t border-border/60 pt-2.5 md:grid-cols-2">
                    <div className="rounded-md border bg-card/85 p-2.5">
                      <div className="mb-1.5 text-xs font-semibold text-success-strong">
                        已消缺问题条目（{activeComparison.resolved_items.length}）
                      </div>
                      {activeComparison.resolved_items.length > 0 ? (
                        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-body">
                          {activeComparison.resolved_items.map((it, idx) => (
                            <li key={`${it.fingerprint || idx}`} className="flex items-start gap-1.5">
                              <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" />
                              <span className="line-through opacity-80">
                                [{it.check_label || getReportTypeLabel(it.check_type)}] {it.title}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="text-xs text-muted-foreground">本轮暂无新消缺条目</div>
                      )}
                    </div>
                    <div className="rounded-md border bg-card/85 p-2.5">
                      <div className="mb-1.5 text-xs font-semibold text-destructive">
                        待继续整改条目（{activeComparison.remaining_items.length}）
                      </div>
                      {activeComparison.remaining_items.length > 0 ? (
                        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs text-body">
                          {activeComparison.remaining_items.map((it, idx) => (
                            <li key={`${it.fingerprint || idx}`} className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="flex min-w-0 flex-1 items-start gap-1.5">
                                <XCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                                <span>
                                  [{it.check_label || getReportTypeLabel(it.check_type)}] {it.title}
                                  {it.suggestion ? ` — ${it.suggestion}` : ''}
                                </span>
                              </span>
                              {canJumpToProjectChapter && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  type="button"
                                  onClick={() =>
                                    handleJumpToChapterFromCheckItem({
                                      locationClues: [it.detail],
                                      titleClue: it.title,
                                      requirement: it.title,
                                      gapAnalysis: it.detail,
                                      suggestion: it.suggestion,
                                      checkLabel: it.check_label || getReportTypeLabel(it.check_type),
                                    })
                                  }
                                  className="h-5.5 shrink-0 px-2 py-0 text-2xs"
                                >
                                  <Edit3 className="size-3" />
                                  <span>去对应章修改</span>
                                </Button>
                              )}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="text-xs text-success-strong">当前复检范围内的待整改条目已清零！</div>
                      )}
                    </div>
                  </div>
                )}
              </Alert>
            );
          })()}

          {/* 报告导出反馈移至结果区顶栏醒目位置，成功/失败立即可见 */}
          {reportExportMsg && (
            <Alert variant={reportExportMsg.type === 'success' ? 'success' : 'danger'}>
              {reportExportMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
              <AlertDescription>{reportExportMsg.text}</AlertDescription>
              <AlertClose onClick={() => setReportExportMsg(null)} aria-label="关闭导出提示" />
            </Alert>
          )}

          {/* 高风险/废标问题提示条（站内模式；修改入口为结果区顶栏的「去修改」） */}
          {checkMode === 'project' && selectedProjectId && resultRiskSummary.hasHighRisk && generateStepAccess.unlocked && (
            <Alert variant="warning">
              <AlertTriangle />
              <AlertDescription>检出高风险或废标隐患，建议修改后再导出。</AlertDescription>
            </Alert>
          )}

          {resultCheckType === 'fullCheck' && typeof results === 'object' && results !== null && 'data' in results && results.data && typeof results.data === 'object' && !Array.isArray(results.data)
            ? renderFullCheckSummary(results.data as Record<string, unknown>, results as Record<string, unknown>)
            : renderSingleCheckResult(results as Record<string, unknown>, resultCheckType)}
        </section>
        </Card>
        );
      })()}

      {/* 历史检查报告加载失败时的轻量非阻塞提示（不再静默吞错） */}
      {checkMode === 'project' && selectedProjectId && reportsLoadError && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertDescription>历史检查报告加载失败：{reportsLoadError}</AlertDescription>
          <AlertAction>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => void loadReports(selectedProjectId)}
            >
              <RefreshCw />
              <span>重新加载</span>
            </Button>
          </AlertAction>
          <AlertClose onClick={() => setReportsLoadError('')} aria-label="关闭历史加载提示" />
        </Alert>
      )}

      {checkMode === 'project' && selectedProjectId && reports.length > 0 && (() => {
        const isHistoryOpen = showHistoryTable || !results;

        // 单份报告的“查看”按钮与“导出”菜单：桌面表格与手机卡片共用
        const renderReportActions = (report: (typeof reports)[number]) => {
          const isCurrentViewed = reportMeta?.reportId === report.id;
          const isRowLoading = loadingReportId === report.id;
          const isRowExporting = Boolean(exportingKey?.startsWith(`${report.id}:`));
          const rowMenuKey = `history:${report.id}`;
          return (
            <>
              <Button
                variant={isCurrentViewed ? 'soft' : 'secondary'}
                size="sm"
                type="button"
                disabled={isRowLoading}
                onClick={() => void handleViewReportDetail(report.id)}
              >
                {isRowLoading ? <Spinner aria-hidden="true" /> : <Eye />}
                <span>{isRowLoading ? '加载中...' : '查看'}</span>
              </Button>
              <DropdownMenu
                open={openExportMenu === rowMenuKey}
                onOpenChange={(open) => setOpenExportMenu(open ? rowMenuKey : null)}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={Boolean(exportingKey)}
                  >
                    {isRowExporting ? <Spinner aria-hidden="true" /> : <Download />}
                    <span>{isRowExporting ? '导出中...' : '导出'}</span>
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-33">
                  <DropdownMenuItem
                    disabled={Boolean(exportingKey)}
                    onSelect={() => void handleExportReport(report.id, 'pdf')}
                  >
                    <Download />
                    <span>PDF</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={Boolean(exportingKey)}
                    onSelect={() => void handleExportReport(report.id, 'html')}
                  >
                    <Download />
                    <span>HTML</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={Boolean(exportingKey)}
                    onSelect={() => void handleExportReport(report.id, 'markdown')}
                  >
                    <Download />
                    <span>Markdown</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          );
        };

        const getRiskLabel = (level: string) => {
          const norm = String(level || '').toLowerCase();
          if (norm === 'high' || norm === 'critical') return '高风险';
          if (norm === 'medium') return '中风险';
          if (norm === 'unrated' || norm === 'unknown') return '未评级';
          if (norm === 'not_applicable') return '不适用';
          return '低风险';
        };

        return (
        <Card asChild className="min-w-0 max-w-full gap-3 px-4 md:px-5">
        <section aria-label="历史检查报告">
          <SectionHeader
            title="历史检查报告"
            titleExtra={<Badge variant="neutral">{reports.length} 份</Badge>}
            actions={
              results ? (
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  onClick={() => setShowHistoryTable((prev) => !prev)}
                >
                  {isHistoryOpen ? <ChevronDown /> : <ChevronRight />}
                  <span>{isHistoryOpen ? '收起历史列表' : '展开历史报告'}</span>
                </Button>
              ) : undefined
            }
          />
          {!results && reportExportMsg && (
            <Alert variant={reportExportMsg.type === 'success' ? 'success' : 'danger'}>
              {reportExportMsg.type === 'success' ? <CheckCircle2 /> : <AlertTriangle />}
              <AlertDescription>{reportExportMsg.text}</AlertDescription>
              <AlertClose onClick={() => setReportExportMsg(null)} aria-label="关闭导出提示" />
            </Alert>
          )}
          {isHistoryOpen && (isMobile ? (
            // 手机端：每份报告一张卡片，第一行类型与风险，第二行生成时间与操作（操作整组靠右，放不下时整组换行）
            <ItemGroup>
              {reports.map((report) => {
                const isCurrentViewed = reportMeta?.reportId === report.id;
                return (
                  <Item
                    key={report.id}
                    role="listitem"
                    variant="outline"
                    size="sm"
                    data-active={isCurrentViewed || undefined}
                    className="gap-y-2"
                  >
                    <ItemContent className="basis-full">
                      <ItemTitle className="flex-wrap text-sm font-medium">
                        <span>{getReportTypeLabel(report.type)}</span>
                        {isCurrentViewed && <Badge variant="primary">当前展示</Badge>}
                        <Badge variant={getRiskBadgeTone(report.risk_level)} className="ml-auto">
                          {getRiskLabel(report.risk_level)}
                        </Badge>
                      </ItemTitle>
                    </ItemContent>
                    <ItemDescription className="tabular-nums">
                      {report.created_at ? new Date(report.created_at).toLocaleString() : '-'}
                    </ItemDescription>
                    <ItemActions className="ml-auto flex-nowrap">
                      {renderReportActions(report)}
                    </ItemActions>
                  </Item>
                );
              })}
            </ItemGroup>
          ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>检查类型</TableHead>
                <TableHead className="w-27.5">风险等级</TableHead>
                <TableHead className="w-47.5">生成时间</TableHead>
                <TableHead className="w-55 text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {reports.map(report => {
                const isCurrentViewed = reportMeta?.reportId === report.id;
                return (
                  <TableRow
                    key={report.id}
                    data-state={isCurrentViewed ? 'selected' : undefined}
                  >
                    <TableCell className="font-medium text-foreground">
                      <div className="inline-flex items-center gap-2">
                        <span>{getReportTypeLabel(report.type)}</span>
                        {isCurrentViewed && (
                          <Badge variant="primary">当前展示</Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={getRiskBadgeTone(report.risk_level)}>
                        {getRiskLabel(report.risk_level)}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {report.created_at ? new Date(report.created_at).toLocaleString() : '-'}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {renderReportActions(report)}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          ))}
        </section>
        </Card>
        );
      })()}
    </PageContainer>
  );
}
